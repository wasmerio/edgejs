#ifndef EDGE_COMPILE_CACHE_H_
#define EDGE_COMPILE_CACHE_H_

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

#include "js_native_api.h"

// Node's on-disk module compile cache (NODE_COMPILE_CACHE,
// module.enableCompileCache()). It keeps the engine's code cache of each
// CommonJS and ES module the default loaders compile from a file, and the
// transpiled text of TypeScript files, in
// <dir>/<node version>-<arch>-<engine tag>-<uid>/<entry>.
//
// The state is per thread, which is per environment: the main thread and each
// Worker enable their own, as each Node Environment does. Entries are written
// as soon as a module is compiled, so flushCompileCache() has nothing to do.
namespace edge_compile_cache {

// Matches internalBinding('modules').cachedCodeTypes.
enum class CodeType : uint32_t {
  kCommonJS = 0,
  kESM = 1,
  kStrippedTypeScript = 2,
  kTransformedTypeScript = 3,
  kTransformedTypeScriptWithSourceMaps = 4,
};

// Matches internalBinding('modules').compileCacheStatus.
enum class EnableStatus : int32_t {
  kFailed = 0,
  kEnabled = 1,
  kAlreadyEnabled = 2,
  kDisabled = 3,
};

struct EnableResult {
  EnableStatus status = EnableStatus::kFailed;
  std::string message;
  std::string directory;
};

// module.enableCompileCache(dir, portable). `env` compiles a one-character
// probe script to read the engine's code cache header for the directory tag.
EnableResult Enable(napi_env env, const std::string& dir, bool portable);

// Start-up enabling from NODE_COMPILE_CACHE (and NODE_COMPILE_CACHE_PORTABLE),
// once per thread, before any user module is compiled.
void EnableFromEnvironment(napi_env env);

bool Enabled();

// The cache directory passed to Enable() made absolute, or "" when off.
const std::string& Directory();

// NODE_DEBUG_NATIVE=COMPILE_CACHE.
bool DebugEnabled();
void Debug(const char* format, ...);

// One cache entry, looked up for one compile.
class Entry {
 public:
  // Looks the entry up when the cache is on and `filename` is an absolute
  // path or a file: URL. False when the cache does not handle this file.
  bool Open(std::string_view filename, CodeType type, std::string_view source_utf8);

  bool active() const { return active_; }
  bool hit() const { return payload_size_ > 0; }
  const uint8_t* payload() const { return hit() ? file_.data() + payload_offset_ : nullptr; }
  size_t payload_size() const { return payload_size_; }
  const char* type_name() const;
  const std::string& source_name() const { return source_name_; }

  // After the engine compiled the module: logs whether it took the cache, and
  // returns true when a fresh payload should be written with Save().
  bool NeedsSave(bool rejected) const;
  void Save(const uint8_t* payload, size_t size);
  // The compile failed (a syntax error), so there is nothing to keep.
  void CompileFailed() const;

 private:
  bool active_ = false;
  CodeType type_ = CodeType::kCommonJS;
  std::string source_name_;
  std::string entry_path_;
  uint32_t source_size_ = 0;
  uint64_t source_hash_ = 0;
  std::vector<uint8_t> file_;
  size_t payload_offset_ = 0;
  size_t payload_size_ = 0;
};

}  // namespace edge_compile_cache

#endif  // EDGE_COMPILE_CACHE_H_
