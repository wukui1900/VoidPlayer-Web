#include <cstdlib>
#include <vvdec/vvdec.h>
#include <vector>
#include <cstdint>
#include <emscripten.h>

static vvdecDecoder* decoder;
static int target;
static std::vector<int32_t> data;
extern "C" bool vpWanted(int au) { return au == target && data.empty(); }
extern "C" void vpWord(int value) {
  if (data.size() >= 8388608) abort();
  data.push_back(value);
}
extern "C" {
EMSCRIPTEN_KEEPALIVE int start(int au) {
  if (decoder) {
    if (vvdec_decoder_close(decoder) != VVDEC_OK) return 0;
    decoder = nullptr;
  }
  data.clear();
  target = au;
  vvdecParams params;
  vvdec_params_default(&params);
  params.threads = params.parseDelay = 0;
  decoder = vvdec_decoder_open(&params);
  return decoder != nullptr;
}
EMSCRIPTEN_KEEPALIVE int feed(unsigned char* bytes, int size) {
  vvdecAccessUnit unit;
  vvdec_accessUnit_default(&unit);
  unit.payload = bytes;
  unit.payloadUsedSize = unit.payloadSize = size;
  vvdecFrame* frame = nullptr;
  int result = size ? vvdec_decode(decoder, &unit, &frame) : vvdec_flush(decoder, &frame);
  if (frame) vvdec_frame_unref(decoder, frame);
  if (!data.empty()) return int(data.size());
  return result == VVDEC_TRY_AGAIN ? 0 : result;
}
EMSCRIPTEN_KEEPALIVE int32_t* output() { return data.data(); }
}
