# DSH 生图（`@local/dsh-image-gen`）

把本机已经能用的生图模型接进 DeepSeek Harness：模型在工作时可以直接调用，也可以把生图任务丢到后台队列后继续干活。

## 三个工具

| 工具 | 作用 | 返回 |
|---|---|---|
| `image_generate` | 立刻生成，同步等待 | 保存好的文件路径、尺寸、字节数，并把图片内联回对话 |
| `image_task` | 把生成交给后台队列 | 立即返回 job id，对话继续 |
| `image_task_status` | 读队列 | 单个 job 或最近若干 job 的状态、文件路径、失败原因 |

参数（`image_generate` / `image_task` 相同）：

| 参数 | 说明 |
|---|---|
| `prompt` | 必填。主体、动作、场景、光线、情绪、镜头。中英文都行 |
| `size` | 画幅提示：`square` / `landscape` / `portrait` / `wide` / `tall`，或 `1920x1080` |
| `resolution` | 输出档位：`1K` / `2K` / `4K`（默认约 1K；4K 单张可达十几 MB） |
| `style` | 风格：`photo` / `anime` / `watercolor` / `oil` / `3d` / `flat` / `poster` / `sketch`，也可直接写自由文本 |
| `negative_prompt` | 不想要的东西 |
| `count` | 跑几次生成，1–4 |
| `model` | 覆盖路由，`provider/model` |
| `output_dir` | 保存目录，相对工作目录或绝对路径 |
| `file_name` | 文件名（不含扩展名） |

## 默认模型

默认 `cloudbase/hy-image-v3.5-preview`（CloudBase Bridge 的混元生图 3.5）。它走 OpenAI 兼容的 `/v1/chat/completions`，提示词进、markdown 图片链接出，所以插件先把提示词拼好（画幅 + 风格 + 负向词），再从回复里提取链接、下载、落盘。

改默认值：在 profile 的 `cordis.patch.yml` 里给这一行加 `config`：

```yaml
- id: image-gen
  name: '@local/dsh-image-gen'
  config:
    provider: cloudbase
    model: hy-image-v3.5-preview
    outputDir: outputs/images
    timeoutMs: 240000
    maxCount: 4
```

## 落盘与附件

- 文件落在会话工作目录下的 `outputs/images/`（可用 `output_dir` 覆盖）。
- 每张图同时写进 DSH 附件库，所以工具结果里直接出现图片；对话刷新后仍能显示。
- 后台任务的记录写在 `$DSH_HOME/image-gen/jobs/<job-id>.json`，宿主重启后 `image_task_status` 仍能读最近的任务。

## 安装

在目标 DSH profile 中安装：打开 DSH Desktop 的插件页，选择「添加插件」并选中本目录；或由 Agent 使用 `plugin_manager` 的 `install_bundle`，把本目录的绝对路径作为 `target`。安装后确认插件行 `@local/dsh-image-gen` 已启用。安装动作由 DSH 写入目标 profile，不需要手工编辑其中的 `package.json` 或 `cordis.patch.yml`。

## 验证

```powershell
Set-Location <插件目录>
node --test
```

测试用模拟的 `llm` / `attachments` 服务和假的 HTTP 下载，不发真实请求。

## 已知边界

- 生图模型的回复只保证是图片链接；**画幅目前由提示词影响，不保证生效**（见 `docs/DETAIL.md` 的实测记录）。
- 链接是带签名的临时 COS 地址，过期后不能再用；插件已经落盘，所以长期可用的是本地文件。
- 一次调用最长等待由 `timeoutMs` 控制，工具本身给到 15 分钟。
