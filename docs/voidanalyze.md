# voidanalyze 离线码流分析

## 安装与快速上手

本指南使用源码仓库。准备与 [发布锁](../scripts/release-analysis.json) 匹配的 [分析核心](https://github.com/Nakiha/VoidPlayer-FFmpeg-Build) 构建产物。同步脚本默认读取相邻仓库的 `dist/voidplayer-analysis`。如果产物在其他位置，先设置 `ANALYSIS_CORE_DIR` 指向包含 manifest.json 的目录。

```sh
npm ci
bash scripts/sync-analysis-core.sh
node cli/main.mjs --help

# 深度分析 VVC 时执行，需要 Git、CMake、C++17 编译器和 Python 3
bash scripts/vvc-inspect/build-server.sh
```

将下方第一行替换为自己的码流路径。在 Bash 中依次执行，先确认能读取文件，再生成分析包，最后查找码量最大的 B 帧。

```sh
VIDEO="sample.266"
node cli/main.mjs probe "$VIDEO"
node cli/main.mjs export "$VIDEO" --preset agent --output report
node cli/main.mjs query report --type B --sort bytes:desc --limit 10 \
  --fields frame,au,poc,bytes,qpMean,score
```

例如，若结果包含 `{"frame":32,"au":17,"poc":32,"bytes":3088}`，继续用同一文件的显示序号 32 查块。下面的坐标和区域适用于至少 128×128 的画面。

```sh
node cli/main.mjs inspect "$VIDEO" --frame 32 --x 64 --y 64
node cli/main.mjs blocks "$VIDEO" --frame 32 --roi 0,0,128,128 --format jsonl > blocks.jsonl
node cli/main.mjs render "$VIDEO" --frame 32 --roi 0,0,128,128 --scale 2 --output frame32
```

## 命令速查

| 命令 | 读取内容或操作 |
| --- | --- |
| `capabilities` | 无需文件，列出命令、格式、编码及依赖 |
| `probe`、`summary` | 首帧基本信息、所选帧的汇总统计 |
| `frames`、`gop` | 逐帧记录、按解码序划分的帧组 |
| `headers`、`refs` | NALU 与容器头、帧参考列表 |
| `bits`、`quality`、`anomalies` | 包大小与块码量估算、无参考质量、码量突增候选 |
| `ctu`、`blocks`、`inspect` | CTU 统计、亮度编码块、指定坐标的块及运动与滤波信息 |
| `roi`、`reference-crops` | 任意矩形的逐帧统计、当前 CU 和 L0/L1 参考区域裁剪 |
| `motion`、`tools` | 运动场连续段、编码工具使用次数和覆盖面积 |
| `export`、`query` | 生成分析包、离线查询已有包目录 |
| `render`、`compare` | 导出指定帧 PNG、比较两个文件的逐帧统计 |

## 参数与输出字段

| 选项 | 用法 |
| --- | --- |
| `--frame`、`--au`、`--poc` | 单值或闭区间，如 `--frame 0:9` 取前十帧。多个条件取交集 |
| `--type B` | 按 I、P、B 筛选。离线查询时用于 frames 表 |
| `--x 64 --y 64` | inspect 必填，原点在编码画面左上角。建议同时指定帧 |
| `--roi x,y,w,h` | blocks、motion、ctu、roi 和 render 支持。宽高必须为正整数 |
| `--format csv --fields frame,bytes` | 选择输出格式和顶层字段，字段之间无空格 |
| `--table frames` | query 默认表。还可选 headers、references，deep 包另有 blocks 和 ctus |
| `--where 'qpMean >= 35'` | 仅 query 支持。表达式用引号包住，防止 shell 误作重定向 |
| `--sort bytes:desc --limit 10` | query 按数值降序取前十条。升序使用 asc |
| `--output DIR` | export、reference-crops 和 render 必填。父目录须存在，DIR 须为新目录 |
| `--scale 2` | render 放大倍数为 1 至 8 的整数，缩放后不超过 6400 万像素 |

帧表常用字段包括 `bytes`（包字节数）、`qpMean`（面积加权 QP）、`cuCount`（块数）、`modePixels`（各预测模式覆盖像素数）、`mvMeanPx`（平均运动长度，单位为亮度像素）和 `score`（无参考质量分，越高越好）。缺失值 null 不等于 0。inspect 的 `block.mv` 包含整块运动场，`motion` 是命中坐标的连续段，`block.tu` 是变换块列表。

## 常用示例

在仓库根目录使用 Node.js 24+。按 README 安装依赖并同步分析 core，确保 public/vendor/voidplayer-analysis 下有匹配的 JS、WASM 与 manifest。VVC 深度模式还需要运行 `bash scripts/vvc-inspect/build-server.sh` 或用 VOIDPLAYER_VVDEC 指向已编译的 inspect。分析可信本地文件时无需浏览器、GPU 或启动 Web 服务。

```sh
npm run --silent voidanalyze -- --help
node cli/main.mjs probe sample.266
node cli/main.mjs summary sample.266
node cli/main.mjs frames sample.266 --frame 0:20 --fields frame,au,poc,type,bytes,qpMean --format csv
node cli/main.mjs refs sample.266 --au 5
node cli/main.mjs headers sample.266 --frame 0
node cli/main.mjs inspect sample.266 --frame 1 --x 16 --y 8
node cli/main.mjs ctu sample.266 --poc 1 --roi 0,0,128,128
node cli/main.mjs motion sample.266 --frame 1 --limit 5 --format jsonl
node cli/main.mjs tools sample.266
node cli/main.mjs compare anchor.266 candidate.266 --frame 0:8
node cli/main.mjs summary --server http://localhost:5284 --media-id ID
```

媒体库模式先读描述，再用返回的版本下载完整文件到临时目录，本地计算后清理。需要足够的临时磁盘空间。仅连接可信服务，不跟随重定向。compare 需要两个本地文件。仅支持分析 core 准入的片源，重点验证 VVC Annex B 和 MP4。H.264、HEVC 可读取基础块和帧数据。VVC 使用 --basic 可跳过原生解码，只有原生模式提供 CTU、工具、运动场、亮度 TU 及 SAO/ALF。probe、headers、refs、quality、bits 默认走基础分析。probe 仅分析第一张输出图片。capabilities 列出命令支持范围，不检测本机依赖。

## 分析包与查询

```sh
node cli/main.mjs export sample.266 --frame 0:3 --preset deep --output detail
node cli/main.mjs query detail --table blocks --where 'lfnstIdx > 0' --limit 10
node cli/main.mjs query detail --table ctus --where 'qpMean >= 35' --sort estimatedBits:desc --limit 5
node cli/main.mjs render sample.266 --frame 1 --roi 0,0,128,128 --scale 2 --output pictures
```

使用尚不存在的输出目录。默认 agent 生成 stream、summary、tools、gops、anomalies 五个 JSON 文件及 frames、references、headers 三个 JSONL 表。quick 跳过原生 VVdeC，仍会解码分析。deep 追加 ctus 和 blocks 表，块内含运动场。完整成功后才写 manifest.json。失败时保留部分结果供排查，query 只接受完整包。大范围 deep 导出前建议先估算少量帧的大小。

query 离线逐行扫描，不启动解码器。where 支持单个数值字段和 <、<=、=、>=、>。排序需同时指定 limit，最大 10000。--fields 选择顶层字段。默认 stdout 为 JSON 数组，可切换 jsonl、csv，嵌套 CSV 单元格保存 JSON。诊断写 stderr。只接受退出码 0 的结果。--limit 限制标准输出记录数，导出包的帧范围使用 --frame、--au 或 --poc。

render 额外需要支持输入格式的 FFmpeg、Python 3 和 Pillow。按 FFmpeg 显示序读取第一视频轨，要求与 core 有一致的帧顺序和编码尺寸。可用 --layers original,prediction,partition,qp,mv,bits 选择图层。QP 使用与播放器一致的 0 至 63 色标。bits 按块估算位数分档，起点为 0、1、8、32、128、512、2048、8192、32768 bit。预测方向未知时使用灰色。MV 仅绘制平移块。原图是 FFmpeg 转换的 RGB 预览，不用于逐样本一致性检验。

## ROI 和参考区域对比

```sh
node cli/main.mjs roi sample.266 --frame 0:9 --roi 16,24,128,96 --format jsonl
node cli/main.mjs motion sample.266 --frame 2 --limit 8
node cli/main.mjs reference-crops sample.266 --frame 2 --x 192 --y 0 --scale 4 --output refs2
```

roi 返回矩形与各编码块的交集像素数、基础模式面积、面积加权 QP 和估算位数。部分相交的块按覆盖比例分配估算位数。qpPixels 和 bitPixels 分别表示对应指标的已知像素数。blocks --roi 仍返回完整块记录。

reference-crops 需要单个显示帧、原生 VVC、FFmpeg 及 Pillow。先用 motion 找到带 L0 或 L1 的位置。按选中 4×4 单元的运动矢量平移整个 CU，用活动列表和 POC 联合匹配参考 AU。再次扫描基础帧信息，找到所需 AU 后停止，得到显示序，输出 current.png、有效的 L0.png 和 L1.png，以及 references.json。原始分数位置与取整后限制在画面内的裁剪矩形均保留。没有矢量、参考关系不唯一或分辨率变化时会报错。裁剪仅供视觉比对，未执行亚像素插值、加权融合或环路滤波前预测重建。

## 统计口径

- frame 是从零开始的显示序号，au 是解码序号。范围两端均包含。POC 可重复，定位单帧优先使用 frame 或 au。timing 保存源时钟，裸流派生时间不等于真实采集时间。
- 坐标为编码亮度像素。ROI 返回相交的完整块。QP 使用有读数的编码亮度面积加权，含边缘填充。qpArea 和 bitArea 标记覆盖范围。modePixels 中 skip 单独计数，普通帧间按中心位置区分 uni 和 bi。工具可重叠，dmvrCondition 表示触发条件。
- MV 的 start 和 count 是 CU 内按光栅顺序排列的 4×4 单元。两列表分别给出 refIdx、refPoc、原始 1/16 像素分量和像素位移。无效列表为 null。运动均值按每个有效列表的覆盖单元计数。refs 为核心给出的参考列表，不能代替 DPB 快照。
- bytes 为包大小，受封装影响。estimatedBits 为块计量估算。score 是无参考模型分数。anomalies 仅标记同配置、帧型、时域层至少五帧且超过组内中位包大小三倍的候选。gop 按解码序关键标志、配置变化和选区缺口分组，不保证可独立解码。
- compare 按显示序对齐，要求用户确保内容同步。差值为第二路减第一路。仅比较包大小、QP、CU 数、无参考分数。尚未提供参考 YUV 或像素差分。
- VVC 深度模式顺序运行分析 core 和原生 VVdeC 两条解码路径，按 AU、切片指纹与块几何校验。重排队列上限 256 MiB。配置切换等导致无法对齐时会退出。选取较晚的帧仍需从头向前解码。

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 找不到 voidplayer-analysis.js 或 WASM | 检查分析核心目录和版本，重新运行同步脚本 |
| 找不到 inspect 或没有执行权限 | 检查 VOIDPLAYER_VVDEC 和可执行权限。只看基本信息可用 `frames sample.266 --basic` |
| Requires native VVC data | 原生专用命令要求 VVC 输入、可用的 inspect，并且不能带 --basic |
| No matching pictures | 检查范围和帧类型。先用 frames 查看显示序、AU 和 POC 的对应关系 |
| EEXIST | 换用新的输出目录，已有分析结果不会被覆盖 |
| Rendering failed | 检查 FFmpeg 能否解码该片源，并用 `python3 -c "from PIL import Image"` 确认 Pillow 可用 |
| query 找不到 blocks.jsonl 或 ctus.jsonl | 对目标帧重新使用 --preset deep 导出到新目录 |
