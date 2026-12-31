# 码流分析工作区实施计划

以 work 分支为基线，保留默认打开的左栏、帧大小和参考图、预测层、50% 透明度、双向 MV 和 Ctrl 画笔。分阶段独立验证，服务端计算失败不得中断播放。

| 顺序 | 交付 | 验收 |
| --- | --- | --- |
| 1 | VVdeC 双会话调度、共享缓存、基于 PTS 的预取 | 两源交替不反复重建，重排样片 AU 0 后覆盖显示帧 1 的 AU 5，关闭释放进程 |
| 2 | 原图查块、固定坐标、有效零值、JSON 往返 | 关闭遮罩仍能查块，切帧保留位置，换源清空，错帧导入被拒 |
| 3 | 常驻分析工具、面板调整与状态 | 互斥着色可关闭，面板可缩放和复位，快捷操作与原菜单同步 |
| 4 | 共用颜色、阈值、预测判定与统计定义 | Web 与 CLI 同一输入得到相同分类、码量色标和面积统计 |
| 5 | 参考区域、ROI、全片汇总 | 双向矢量分别给出参考坐标，边界按交集，统计注明范围与覆盖度 |

验证使用真实 VVC 8/10 bit、裸流和 MP4、单元测试、生产构建及浏览器操作。后续专项以硬件 4K 基准评估 Worker 解包和 GPU 调优。真实 DPB、滤波前后像素及分数像素运动补偿需另行扩展原生采集协议，不能从参考列表或裁剪图推断。

## 分阶段验证记录

1. 同时打开 vvc-test.266 与 vvc-ten.266，各请求 AU 0。等待预取后分别读取 AU 5、AU 2，均命中内存，两个原生会话保持不变。观察到的解码游标分别为 6、4。该测试验证缓存策略，未测硬件吞吐。
2. 在 Chromium 打开媒体库 vvc-test.mp4，关闭着色，点击原图打开检查器，跳到 0.2 秒。检查坐标保持、当前 AU 更新、ROI 重算。导入测试覆盖裸 trace、旧版包装、新版包装、错 AU 和未知版本。
3. 在 144 帧样片检查五种模式重复点击、缩放与水平滚动、柱状图及参考图双击、左键查块、Ctrl 画笔。对右侧分隔条验证键盘宽度调整。原图模式单独开启 MV 后无基础填色。
4. CLI 及浏览器共同使用 shared/analysis/bitstream/visualization.ts。测试包含 Skip 优先、LFNST、MIP、MTS、同一 CU 内方向变化、缺失 QP 和零值。
5. 49 帧样片全片统计为 I 2、P 0、B 47。显示帧 2 的 (192,0) 命中双向预测，参考 POC 分别为 0、8，原始纵向位移分别为 0.125、−0.0625 像素。CLI 输出三张整数位置裁剪及坐标记录。

## 回归命令

```sh
npm run build
node --test test/unit/analysis-canvas.test.ts test/unit/analysis-products.test.ts test/unit/analysis-geometry.test.ts test/unit/bitstream-analysis.test.ts test/unit/voidanalyze.test.mjs test/contract/test-design.test.mjs
node --test --test-name-pattern='native VVC' test/media/bitstream-analysis-server.test.ts
node cli/main.mjs roi fixtures/video/vvc-test.266 --frame 1 --roi 1,1,10,10
node cli/main.mjs reference-crops fixtures/video/vvc-test.266 --frame 2 --x 192 --y 0 --output refs2
```

最后两项依赖本地样片和原生采集器。裁剪还需 FFmpeg 和 Pillow。输出目录须不存在。

## 后续测量和扩展

- 选择同源 1080p、4K 的短 GOP 和长 GOP 样片，固定浏览器、硬件和服务端配置，对冷启动、顺序前进、反向逐帧、双路同步各重复 30 次。分别记录点击到上屏和点击到完整遮罩的 P50、P95，另报服务端解码、浏览器解包、绘制、缓存来源、RSS 和主线程长任务。与 work 基线对照。
- 若主线程解包占用显著，先在 Worker 里校验并生成可转移的紧凑索引，再与当前实现逐块比对。避免跨线程复制完整对象图。若瓶颈在解码，评估原生单次解码合并统计，并保留独立交叉验证。
- 后续按原生协议、共享模型、界面和导出顺序扩展 DPB 快照、滤波阶段像素和像素差分。逐项加入能力声明与缺失状态，不将未知值填成零。
