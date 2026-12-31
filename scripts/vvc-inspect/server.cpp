// One little-endian stream per random access interval. Never open media paths here.
#include <vvdec/vvdec.h>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <vector>
#include <deque>
#ifdef __linux__
#include <sys/resource.h>
#endif

// A single decode call may reconstruct several pictures. Keep the wire
// protocol one picture per reply, including delayed pictures at EOF.
static std::deque<std::vector<int32_t>> pending;
static size_t queuedWords;
static int first;
extern "C" bool vpWanted(int au) {
  if (au < first) return false;
  if (++queuedWords > 8388608) std::abort();
  pending.emplace_back().push_back(au);
  return true;
}
extern "C" void vpWord(int value) {
  if (++queuedWords > 8388608) std::abort();
  pending.back().push_back(value);
}

int main() {
#ifdef __linux__
  // Bound decoder allocations independently of the Node process.
  const rlimit limit{1536ULL << 20, 1536ULL << 20};
  if (setrlimit(RLIMIT_AS, &limit) != 0) return 8;
#endif
  if (fread(&first, 4, 1, stdin) != 1) return 1;
  vvdecParams params;
  vvdec_params_default(&params);
  params.threads = params.parseDelay = 0;
  params.logLevel = VVDEC_SILENT;
  auto decoder = vvdec_decoder_open(&params);
  if (!decoder) return 2;
  std::vector<unsigned char> buffer;
  uint32_t count;
  while (fread(&count, 4, 1, stdin) == 1) {
    if (count > 65536) return 3;
    for (uint32_t n = 0; n < (count ? count : unsigned(pending.empty())); ++n) {
      vvdecAccessUnit unit;
      vvdec_accessUnit_default(&unit);
      if (count) {
        uint32_t size;
        if (fread(&size, 4, 1, stdin) != 1 || size > 33554432) return 4;
        buffer.resize(size + 4);
        buffer[3] = 1;
        if (fread(buffer.data() + 4, 1, size, stdin) != size) return 5;
        unit.payload = buffer.data();
        unit.payloadUsedSize = unit.payloadSize = int(buffer.size());
      }
      vvdecFrame* frame = nullptr;
      int result = count ? vvdec_decode(decoder, &unit, &frame) : vvdec_flush(decoder, &frame);
      if (frame) vvdec_frame_unref(decoder, frame);
      if (result < 0 && result != VVDEC_TRY_AGAIN && result != VVDEC_EOF) return 6;
    }
    uint32_t size = pending.empty() ? 0 : pending.front().size();
    if (!size && !count) break;
    if (fwrite(&size, 4, 1, stdout) != 1 || (size && fwrite(pending.front().data(), 4, size, stdout) != size) || fflush(stdout)) return 7;
    if (size) {
      queuedWords -= size;
      pending.pop_front();
    }
  }
  return vvdec_decoder_close(decoder) != VVDEC_OK;
}
