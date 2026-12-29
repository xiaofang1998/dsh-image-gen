# 生图插件详情

`@local/dsh-image-gen`（显示名：生图）把本机已有的生图模型接进 DeepSeek Harness，让模型在工作时直接调用，或把生图任务分配给后台队列。

## 一、模型与协议（实测）

| 项 | 值 |
|---|---|
| 默认路由 | `cloudbase` / `hy-image-v3.5-preview`（CloudBase Bridge 的 Hunyuan Image 3.5 Preview） |
| 端点 | OpenAI 兼容 `POST /v1/chat/completions`（`http://127.0.0.1:3425/v1`） |
| 提示词 | 普通 user 文本 |
| 回复 | 一段 markdown：`![生成的图片](<签名 COS URL>)` + `[打开原图](<同一 URL>)` |
| 默认尺寸 | 1024×1024 |
| 典型耗时 | 9–15 秒（1K）；4K 约 37 秒 |

关键实测结论（用真实请求逐条验证）：

1. **请求侧的 `size` / `width` / `height` / `resolution` / `aspect_ratio` / `n` / `seed` / `response_format` / `style` 全部被忽略**，传了也不报错。
2. **画幅只能靠提示词**，而且必须是显式写法：`宽高比 16:9` 有效（输出 1408×784），只写「16:9 横幅构图」无效（仍是 1024×1024）。本插件因此把 `size` 参数翻译成 `宽高比 W:H` 追加到提示词。
3. **分辨率关键字有效**，但必须单独成段或带标签：`分辨率 2K` / `2K` 独立一段会被识别（`2K` + 16:9 → 2560×1440；`4K, 1:1` → 4096×4096，约 13.9MB）。因此 `resolution` 参数同样只是提示词的一部分，本插件写成 `分辨率 2K` 单独一行。
4. **`n>1` 无效**：一次请求只回一张图。本插件的 `count` 因此是「跑 N 次生成」，不是请求里的 `n`。
5. **链接指向的实际文件通常是 JPEG**，即使 URL 以 `.png` 结尾、`content-type` 永远报 `image/png`。1024 与 2K 档、以及带比例的输出都是 JPEG（`ff d8 ff e1`），只有 4K 输出才是真 PNG。插件按文件头判定真实格式，落盘为 `.jpg`，附件库按 `image/jpeg` 提交；照抄 content-type 会被附件库按「声明与字节不符」拒绝。
6. **链接里的 `&` 是 HTML 转义过的 `&amp;`**，直接下载会带错查询串；插件先反转义再下载。
7. 同一条回复里会出现同一张图的两次链接（内联图 + 打开原图），插件按 URL 去重。
8. 签名 URL 有效期为 12 小时（`q-sign-time` 跨度 43200 秒），未签名或改签名都是 403，过期即不可用，所以必须落盘。偶发 `ECONNRESET`，插件对下载做 3 次退避重试。
9. 生成结果右下角带「AI生成」水印，属于模型侧行为，插件不处理。
10. 该网关只有 `/v1/chat/completions`；`/v1/images/generations|edits|variations` 一律 400。匿名请求也会返回 200，所以「能用」不代表鉴权通过。

## 二、工具

### `image_generate`（同步）

```
prompt*  size  resolution  style  negative_prompt  count  model  output_dir  file_name
```

- 提示词按 `prompt` → 分辨率关键字 → `宽高比 W:H` → 风格 → 负向词 的顺序拼成多行中文，实测这个顺序能同时生效。
- 每次生成一轮，下载全部去重后的链接，写文件（`wx` 占位，撞名自动加随机后缀），再写附件。
- 返回值：`{ provider, model, prompt, dir, images[], elapsedMs }`，每个 image 含 `path / name / url / mediaType / bytes / width / height / attachment`。
- `output.render` 输出「文本摘要 + 每张图的 ImageBlock」，所以对话里直接看到图。
- 工具超时 15 分钟；单次请求超时由 `timeoutMs`（默认 240 秒）控制。

### `image_task`（异步分配）

- 入参同 `image_generate`（不含 `output_dir` 之外的交互项）。
- 立即返回 job：`{ id, status: 'queued', prompt, model, count, sessionId, createdAt, ... }`。
- 后台按 FIFO 串行执行（生图是重任务，串行最稳）；**不继承调用方的 AbortSignal**，所以对话继续、甚至该轮结束，任务照样跑完。
- 结果落 `$DSH_HOME/image-gen/jobs/<job-id>.json`，宿主重启后仍可读。

### `image_task_status`

- 传 `id` 读单个任务，不传读最近 `limit`（默认 10）个。
- 内存中的实时状态优先于磁盘记录，磁盘记录用于补历史。
- 渲染成「状态 + 文件路径」，已完成的图片同样内联。

## 三、文件与附件

- 默认目录：`<会话工作目录>/outputs/images`，可被 `output_dir` 覆盖（相对路径按工作目录解析）。
- 每次写文件都同时 `ctx.attachments.saveImage()`，得到 `ImageAttachmentRef`；附件写入失败只降级为「只有本地文件」，不影响工具成功。
- 图片是否内联取决于当前模型是否声明 `image` 输入模态；纯文本模型仍能看到文件路径。

## 四、配置

```yaml
- id: image-gen
  name: '@local/dsh-image-gen'
  config:
    provider: cloudbase        # llm 路由
    model: hy-image-v3.5-preview
    outputDir: outputs/images
    timeoutMs: 240000
    maxCount: 4
```

## 五、边界

- 只支持「提示词 → 图片」；参考图/图生图没有实现，因为该路由的 `input` 模态只有 `text`。
- 画幅与分辨率是**提示词级**控制，模型可以不完全遵守；需要像素级精确时应当出图后自行裁剪。
- 4K 输出单张可达十几 MB，附件库有大小上限，超限时只保留本地文件。

## 六、验证

```powershell
node --test
```

6 个用例覆盖：链接去重与反转义、真实格式判定、文件命名与 `count`、无链接回复的报错、后台队列的成功/失败与事后读取、工具渲染或配置边界。测试用模拟 `llm` / `attachments` 与假 HTTP，不发真实请求。
