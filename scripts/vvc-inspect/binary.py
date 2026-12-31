"""Generate the worker hook from the same traversal as the native reference."""
from pathlib import Path
import re

source = Path(__file__).with_name('trace.inc').read_text()
print('''extern "C" bool vpWanted(int);
extern "C" void vpWord(int);
static void vpTrace(Picture* pic)
{
  if (!vpWanted(pic->getDecodingOrderNumber())) return;
  auto emitWords = [](auto... values) {
    for (int word : {int(values)...}) vpWord(word);
  };''')
source = source[source.index('  CodingStructure&'):]
# Stream tags -100..-105. Split sequences end in -1.
def replace(m):
    fmt, args = m.groups()
    if not args:
        return 'emitWords(' + ', '.join(fmt.split()) + ');'
    tag = next((i for i, name in enumerate(['FRAME', 'CTU', 'CU', 'TU', 'MV', 'BASE']) if fmt.startswith(name)), None)
    literal = fmt.split('%')[0].strip()
    prefix = str(-100 - tag) if tag is not None else literal
    if prefix:
        assert int(prefix) in (-100, -101, -102, -103, -104, -105, 1, 2)
    return 'emitWords(' + (prefix + ', ' if prefix else '') + args[2:] + ');'

source = re.sub(r'printf\("([^"]*)"(.*?)\);', replace, source, flags=re.S)
print(source.replace('puts(".");', 'vpWord(-1);').replace('puts("");',''))
