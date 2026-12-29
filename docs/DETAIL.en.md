# Image generation plugin details

`@local/dsh-image-gen` (display name: Image generation) connects an image model already available on this machine to DeepSeek Harness. The model can call it while working, or hand a generation to a background queue.

## 1. Model and protocol (measured)

| Item | Value |
| --- | --- |
| Default route | `cloudbase` / `hy-image-v3.5-preview` (Hunyuan Image 3.5 Preview through CloudBase Bridge) |
| Endpoint | OpenAI-compatible `POST /v1/chat/completions` (`http://127.0.0.1:3425/v1`) |
| Prompt | Ordinary user text |
| Reply | Markdown with `![generated image](<signed COS URL>)` and an "open original" link to the same URL |
| Default size | 1024 x 1024 |
| Typical duration | 9 to 15 seconds at 1K; about 37 seconds at 4K |

Measured behaviour:

1. Request-side `size`, `width`, `height`, `resolution`, `aspect_ratio`, `n`, `seed`, `response_format` and `style` fields are ignored without error.
2. Aspect ratio is controlled only through an explicit prompt such as `宽高比 16:9` (which produced 1408 x 784); vague wording did not change the default square. The plugin turns `size` into an explicit `宽高比 W:H` prompt hint.
3. Resolution keywords work when separated with an explicit label or paragraph, such as `分辨率 2K`. The plugin adds `resolution` as its own prompt line.
4. A single request returns one image even if `n > 1` is requested. The plugin's `count` runs that many separate generations.
5. The downloaded file is usually JPEG even when the signed URL ends in `.png` and the response claims `image/png`; 4K output was PNG. The plugin detects the real format from the file header and saves and attaches it with that media type.
6. HTML-escaped ampersands in reply URLs are unescaped before downloading, and duplicate links to the same image are de-duplicated.
7. Signed COS URLs expire after 12 hours. The plugin downloads the image to disk; the local file is the durable copy. Download retries handle transient connection resets.
8. The model adds an "AI generated" watermark at the lower right; the plugin leaves it untouched.
9. The gateway exposes only `/v1/chat/completions`; image generation, edit and variation endpoints return 400. Anonymous requests can also return 200, so a successful response does not prove authentication.

## 2. Tools

### `image_generate` (synchronous)

Parameters: `prompt` (required), `size`, `resolution`, `style`, `negative_prompt`, `count`, `model`, `output_dir`, `file_name`.

The prompt combines the request, resolution, explicit aspect-ratio hint, style and negative prompt. Each generation downloads the de-duplicated images, writes collision-safe files, saves attachments and returns provider, model, prompt, directory, images (path, name, URL, media type, bytes, dimensions and attachment) and elapsed time. When the current model supports image input, `output.render` includes each image as an ImageBlock so it appears inline in the chat.

### `image_task` (background queue)

Takes the same generation parameters and immediately returns a queued job with its id, status, prompt, model, count, session id and creation time. Jobs run serially in FIFO order. The task does not inherit the caller's AbortSignal, so it can finish after the turn ends. Progress and results are persisted under `$DSH_HOME/image-gen/jobs/<job-id>.json` and survive a host restart.

### `image_task_status`

Pass `id` to inspect one job or omit it to list the most recent jobs (`limit`, default 10). In-memory live status takes precedence over persisted records. Status output includes state and file paths, and completed images are rendered inline when supported.

## 3. Files and attachments

Images are saved under `<session working directory>/outputs/images` by default; `output_dir` overrides this and relative paths resolve from the working directory. Each image is also saved through `ctx.attachments.saveImage()`. If attachment storage fails, the generation still succeeds with local files only. Text-only models still receive file paths even though they cannot view the images.

## 4. Configuration

```yaml
- id: image-gen
  config:
    provider: cloudbase
    model: hy-image-v3.5-preview
    outputDir: outputs/images
    timeoutMs: 240000
    maxCount: 4
```

`timeoutMs` is the per-request timeout; tools allow up to 15 minutes. The default provider and model can be changed here or per call when the route is configured in DSH.

## 5. Boundaries

- Text-to-image only; reference images and image editing are not implemented.
- Aspect ratio, resolution and style are prompt hints. The model may not follow them exactly; crop the output for exact pixel dimensions.
- 4K output can be over ten megabytes. If it exceeds the attachment limit, only the local file remains.
- Generation sends your prompt to whichever model provider the configured route uses and consumes that provider's quota or billing.

## 6. Verification

Run `node --test`. The six tests cover link de-duplication and unescaping, real format detection, naming and `count`, missing-link failures, background success/failure and status reads, and tool rendering or configuration boundaries. They use fake model and attachment services plus fake HTTP, with no real generation requests.
