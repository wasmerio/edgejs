#include "edge_compile_cache.h"

#define XXH_INLINE_ALL
#include "xxhash/xxhash.h"

#include <cctype>
#include <cerrno>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <initializer_list>
#include <string>
#include <system_error>

#if defined(_WIN32)
#include <fcntl.h>
#include <io.h>
#else
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

#include "edge_buffer_lease.h"
#include "edge_bytecode.h"
#include "edge_bytecode_cache.h"
#include "edge_bytecode_io.h"
#include "edge_path.h"
#include "node_version.h"

namespace edge_compile_cache {
namespace {

using edge_bytecode_cache::io::ReadU32;
using edge_bytecode_cache::io::ReadU64;
using edge_bytecode_cache::io::WriteU32;
using edge_bytecode_cache::io::WriteU64;

// Entry layout, little-endian:
//   [u32] magic          [u32] format version
//   [u32] code type      [u32] source size
//   [u64] XXH3-64 of the source
//   [u32] payload size   [u32] reserved (0)
//   [u64] XXH3-64 of the payload
//   ... payload ...
// The payload hash matters: release V8 checks its own code cache checksum
// only under --verify-snapshot-checksum, so a damaged entry would otherwise
// reach the deserializer.
constexpr uint32_t kMagic = 0x43434445;  // "EDCC"
constexpr uint32_t kFormatVersion = 1;
constexpr size_t kHeaderSize = 40;

struct State {
  bool environment_checked = false;
  bool enabled = false;
  bool portable = false;
  std::string directory;             // absolute, as given to Enable()
  std::string normalized_directory;  // for portable relative paths
  std::string tagged_directory;      // directory/<tag>, where entries live
};

thread_local State t_state;

const char* TypeName(CodeType type) {
  switch (type) {
    case CodeType::kCommonJS:
      return "CommonJS";
    case CodeType::kESM:
      return "ESM";
    case CodeType::kStrippedTypeScript:
      return "StrippedTypeScript";
    case CodeType::kTransformedTypeScript:
      return "TransformedTypeScript";
    case CodeType::kTransformedTypeScriptWithSourceMaps:
      return "TransformedTypeScriptWithSourceMaps";
  }
  return "Unknown";
}

bool IsTranspileType(CodeType type) {
  return type == CodeType::kStrippedTypeScript || type == CodeType::kTransformedTypeScript ||
         type == CodeType::kTransformedTypeScriptWithSourceMaps;
}

const char* Arch() {
#if defined(__x86_64__) || defined(_M_X64)
  return "x64";
#elif defined(__aarch64__) || defined(_M_ARM64)
  return "arm64";
#elif defined(__arm__) || defined(_M_ARM)
  return "arm";
#elif defined(__i386__) || defined(_M_IX86)
  return "ia32";
#elif defined(__wasm32__)
  return "wasm32";
#else
  return "unknown";
#endif
}

std::string Hex(uint64_t value, int digits) {
  static constexpr char kDigits[] = "0123456789abcdef";
  std::string out(static_cast<size_t>(digits), '0');
  for (int i = digits - 1; i >= 0; --i) {
    out[static_cast<size_t>(i)] = kDigits[value & 0xf];
    value >>= 4;
  }
  return out;
}

// N-API has no ScriptCompiler::CachedDataVersionTag(), and the engine's
// version is not reported in the imported-N-API build, so hash what V8 checks
// before it takes a code cache, read from the header of one code cache made
// for a one-character script: the magic number, the version hash, the flag
// hash and the read-only snapshot checksum (u32 0, 1, 3 and 4; 2 is the
// source hash). If V8 moves those, the directory is only named less
// precisely: V8 still refuses a cache it did not write.
std::string EngineTag(napi_env env) {
  std::string material = edge_bytecode_cache::EngineCacheTag();
  napi_value source = nullptr;
  napi_value filename = nullptr;
  if (napi_create_string_utf8(env, "0", 1, &source) == napi_ok &&
      napi_create_string_utf8(env, "[edge compile cache probe]", NAPI_AUTO_LENGTH, &filename) == napi_ok) {
    EdgeBytecode probe;
    napi_value bytes = nullptr;
    EdgeBufferLease lease;
    if (probe.Open(env, source, filename, unofficial_napi_bytecode_shape_script, nullptr, nullptr, 0, 0) ==
            napi_ok &&
        probe && probe.Serialize(&bytes) == napi_ok && bytes != nullptr &&
        lease.Acquire(env, bytes, unofficial_napi_buffer_access_read)) {
      const uint8_t* data = lease.data();
      if (lease.size() >= 20) {
        for (size_t word : {0, 1, 3, 4}) {
          material.append(reinterpret_cast<const char*>(data + word * 4), 4);
        }
      } else {
        material.append(reinterpret_cast<const char*>(data), lease.size());
      }
    }
    bool pending = false;
    napi_value ignored = nullptr;
    if (napi_is_exception_pending(env, &pending) == napi_ok && pending) {
      (void)napi_get_and_clear_last_exception(env, &ignored);
    }
  }
  return Hex(static_cast<uint32_t>(XXH3_64bits(material.data(), material.size())), 8);
}

// Node: $NODE_VERSION-$ARCH-$CACHE_DATA_VERSION_TAG-$UID, so users sharing a
// directory do not trip over each other's permissions.
std::string CacheVersionTag(napi_env env) {
  std::string tag = std::string(NODE_VERSION) + '-' + Arch() + '-' + EngineTag(env);
#if !defined(_WIN32)
  tag += '-' + std::to_string(static_cast<unsigned long>(getuid()));
#endif
  return tag;
}

bool ReadEntryFile(const std::string& path, std::vector<uint8_t>* out, std::string* error) {
  out->clear();
#if defined(_WIN32)
  if (!edge_bytecode_cache::io::ReadFileFully(path, out)) {
    *error = "cannot read";
    return false;
  }
  return true;
#else
  const int fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    *error = std::strerror(errno);
    return false;
  }
  struct stat st {};
  if (::fstat(fd, &st) != 0 || st.st_size < static_cast<off_t>(kHeaderSize)) {
    *error = "reading header failed";
    ::close(fd);
    return false;
  }
  out->resize(static_cast<size_t>(st.st_size));
  size_t done = 0;
  while (done < out->size()) {
    const ssize_t n = ::read(fd, out->data() + done, out->size() - done);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    done += static_cast<size_t>(n);
  }
  ::close(fd);
  if (done != out->size()) {
    *error = "short read";
    out->clear();
    return false;
  }
  return true;
#endif
}

// In place rather than a temporary file renamed over the entry: some WASIX
// hosts' file systems mishandle two renames onto one name at once, and a test
// runner's workers all write the same entries. A reader that meets a
// half-written entry finds its hashes wrong and takes a miss.
bool WriteEntryFile(const std::string& path, const std::vector<uint8_t>& header, const uint8_t* payload,
                    size_t payload_size, std::string* error) {
  std::error_code ec;
  std::filesystem::remove(path, ec);
#if defined(_WIN32)
  const int fd = ::_open(path.c_str(), _O_WRONLY | _O_CREAT | _O_EXCL | _O_BINARY, 0644);
#else
  const int fd = ::open(path.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0644);
#endif
  if (fd < 0) {
    *error = std::strerror(errno);
    return false;
  }
  auto write_all = [fd](const uint8_t* data, size_t size) {
    while (size > 0) {
#if defined(_WIN32)
      const int n = ::_write(fd, data, static_cast<unsigned int>(size));
#else
      const ssize_t n = ::write(fd, data, size);
      if (n < 0 && errno == EINTR) continue;
#endif
      if (n <= 0) return false;
      data += n;
      size -= static_cast<size_t>(n);
    }
    return true;
  };
  const bool ok = write_all(header.data(), header.size()) && write_all(payload, payload_size);
  if (!ok) *error = std::strerror(errno);
#if defined(_WIN32)
  ::_close(fd);
#else
  ::close(fd);
#endif
  if (!ok) std::filesystem::remove(path, ec);
  return ok;
}

std::string GetEnv(const char* name, bool* present = nullptr) {
  const char* value = std::getenv(name);
  if (present != nullptr) *present = value != nullptr;
  return value != nullptr ? std::string(value) : std::string();
}

}  // namespace

bool DebugEnabled() {
  static const bool enabled = [] {
    std::string value = GetEnv("NODE_DEBUG_NATIVE");
    for (char& ch : value) ch = static_cast<char>(std::toupper(static_cast<unsigned char>(ch)));
    return value.find("COMPILE_CACHE") != std::string::npos;
  }();
  return enabled;
}

void Debug(const char* format, ...) {
  if (!DebugEnabled()) return;
  va_list args;
  va_start(args, format);
  std::vfprintf(stderr, format, args);
  va_end(args);
}

bool Enabled() {
  return t_state.enabled;
}

const std::string& Directory() {
  return t_state.directory;
}

EnableResult Enable(napi_env env, const std::string& dir, bool portable) {
  EnableResult result;
  bool disabled = false;
  (void)GetEnv("NODE_DISABLE_COMPILE_CACHE", &disabled);
  if (disabled) {
    result.status = EnableStatus::kDisabled;
    result.message = "Disabled by NODE_DISABLE_COMPILE_CACHE";
    Debug("[compile cache] %s.\n", result.message.c_str());
    return result;
  }
  if (t_state.enabled) {
    result.status = EnableStatus::kAlreadyEnabled;
    result.directory = t_state.directory;
    return result;
  }

  const std::string cache_tag = CacheVersionTag(env);
  const std::string directory = edge_path::PathResolve({dir});
  const std::string tagged_directory = (std::filesystem::path(directory) / cache_tag).string();
  Debug("[compile cache] resolved path %s + %s -> %s\n", dir.c_str(), cache_tag.c_str(), tagged_directory.c_str());

  std::error_code ec;
  std::filesystem::create_directories(tagged_directory, ec);
  if (!ec && !std::filesystem::is_directory(tagged_directory, ec)) {
    ec = std::make_error_code(std::errc::not_a_directory);
  }
  Debug("[compile cache] creating cache directory %s...%s\n", tagged_directory.c_str(),
        ec ? ec.message().c_str() : "success");
  if (ec) {
    result.status = EnableStatus::kFailed;
    result.message = "Cannot create cache directory: " + ec.message();
    Debug("[compile cache] %s\n", result.message.c_str());
    return result;
  }

  t_state.enabled = true;
  t_state.portable = portable;
  t_state.directory = directory;
  t_state.normalized_directory = edge_path::NormalizeFileURLOrPath(directory);
  t_state.tagged_directory = tagged_directory;
  result.status = EnableStatus::kEnabled;
  result.directory = directory;
  return result;
}

void EnableFromEnvironment(napi_env env) {
  if (t_state.environment_checked) return;
  t_state.environment_checked = true;
  const std::string dir = GetEnv("NODE_COMPILE_CACHE");
  if (dir.empty()) return;
  const bool portable = GetEnv("NODE_COMPILE_CACHE_PORTABLE") == "1";
  (void)Enable(env, dir, portable);
}

const char* Entry::type_name() const {
  return TypeName(type_);
}

bool Entry::Open(std::string_view filename, CodeType type, std::string_view source_utf8) {
  active_ = false;
  file_.clear();
  payload_offset_ = 0;
  payload_size_ = 0;
  if (!t_state.enabled || filename.empty()) return false;
  const bool is_url = filename.rfind("file:", 0) == 0;
  if (!is_url && !edge_path::IsAbsoluteFilePath(filename)) return false;
  std::string key_path = edge_path::NormalizeFileURLOrPath(filename);
  if (key_path.empty()) return false;
  if (t_state.portable) {
    const std::string relative =
        std::filesystem::path(key_path).lexically_relative(t_state.normalized_directory).generic_string();
    if (!relative.empty()) {
      key_path = relative;
      Debug("[compile cache] using relative path %s from %s\n", key_path.c_str(), t_state.directory.c_str());
    }
  }

  type_ = type;
  source_name_.assign(filename.data(), filename.size());
  source_size_ = static_cast<uint32_t>(source_utf8.size());
  source_hash_ = XXH3_64bits(source_utf8.data(), source_utf8.size());
  std::string key_material(4, '\0');
  const uint32_t type_value = static_cast<uint32_t>(type);
  for (int i = 0; i < 4; ++i) key_material[static_cast<size_t>(i)] = static_cast<char>(type_value >> (8 * i));
  key_material += key_path;
  entry_path_ = t_state.tagged_directory + '/' + Hex(XXH3_64bits(key_material.data(), key_material.size()), 16);
  active_ = true;

  Debug("[compile cache] reading cache from %s for %s %s...", entry_path_.c_str(), type_name(), source_name_.c_str());
  std::string error;
  if (!ReadEntryFile(entry_path_, &file_, &error)) {
    Debug(" %s\n", error.c_str());
    return true;
  }
  const uint8_t* data = file_.data();
  const uint32_t magic = ReadU32(data, 0);
  const uint32_t version = ReadU32(data, 4);
  const uint32_t stored_type = ReadU32(data, 8);
  const uint32_t stored_source_size = ReadU32(data, 12);
  const uint64_t stored_source_hash = ReadU64(data, 16);
  const uint32_t stored_payload_size = ReadU32(data, 24);
  const uint64_t stored_payload_hash = ReadU64(data, 32);
  Debug("[%u %u %u %u %u]...", magic, version, stored_type, stored_source_size, stored_payload_size);
  const char* mismatch = nullptr;
  std::string detail;
  if (magic != kMagic || version != kFormatVersion) {
    mismatch = "magic number mismatch";
  } else if (stored_type != type_value) {
    mismatch = "code type mismatch";
  } else if (stored_source_size != source_size_) {
    mismatch = "code size mismatch";
    detail = ": expected " + std::to_string(source_size_) + ", actual " + std::to_string(stored_source_size);
  } else if (stored_source_hash != source_hash_) {
    mismatch = "code hash mismatch";
    detail = ": expected " + Hex(source_hash_, 16) + ", actual " + Hex(stored_source_hash, 16);
  } else if (stored_payload_size == 0 || file_.size() - kHeaderSize != stored_payload_size) {
    mismatch = "cache size mismatch";
    detail = ": expected " + std::to_string(stored_payload_size) + ", actual " +
             std::to_string(file_.size() - kHeaderSize);
  } else if (XXH3_64bits(data + kHeaderSize, stored_payload_size) != stored_payload_hash) {
    mismatch = "cache hash mismatch";
  }
  if (mismatch != nullptr) {
    Debug("%s%s\n", mismatch, detail.empty() ? ":" : detail.c_str());
    file_.clear();
    return true;
  }
  payload_offset_ = kHeaderSize;
  payload_size_ = stored_payload_size;
  Debug(" success, size=%zu\n", payload_size_);
  return true;
}

bool Entry::NeedsSave(bool rejected) const {
  if (!active_) return false;
  Debug("[compile cache] V8 code cache for %s %s was %s, ", type_name(), source_name_.c_str(),
        rejected ? "rejected" : (!hit() ? "not initialized" : "accepted"));
  if (hit() && !rejected) {
    Debug("keeping the in-memory entry\n");
    Debug("[compile cache] skip persisting %s %s because cache was the same\n", type_name(), source_name_.c_str());
    return false;
  }
  Debug("%s the in-memory entry\n", hit() ? "refreshing" : "initializing");
  return true;
}

void Entry::CompileFailed() const {
  if (!active_) return;
  Debug("[compile cache] skip persisting %s %s because the cache was not initialized\n", type_name(),
        source_name_.c_str());
}

void Entry::Save(const uint8_t* payload, size_t size) {
  if (!active_ || payload == nullptr || size == 0 || size > UINT32_MAX) return;
  if (IsTranspileType(type_)) {
    Debug("[compile cache] saving transpilation cache for %s %s\n", type_name(), source_name_.c_str());
  }
  std::vector<uint8_t> header(kHeaderSize, 0);
  WriteU32(&header, 0, kMagic);
  WriteU32(&header, 4, kFormatVersion);
  WriteU32(&header, 8, static_cast<uint32_t>(type_));
  WriteU32(&header, 12, source_size_);
  WriteU64(&header, 16, source_hash_);
  WriteU32(&header, 24, static_cast<uint32_t>(size));
  WriteU64(&header, 32, XXH3_64bits(payload, size));
  Debug("[compile cache] writing cache for %s %s to %s [%u %u %u %u %zu]...", type_name(), source_name_.c_str(),
        entry_path_.c_str(), kMagic, kFormatVersion, static_cast<uint32_t>(type_), source_size_, size);
  std::string error;
  if (WriteEntryFile(entry_path_, header, payload, size, &error)) {
    Debug("success\n");
  } else {
    Debug("failed: %s\n", error.c_str());
  }
}

}  // namespace edge_compile_cache
