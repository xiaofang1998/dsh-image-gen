/**
 * Image generation for DeepSeek Harness.
 *
 * Turns one model that is already reachable through the `llm` service (by
 * default CloudBase Bridge `cloudbase/hy-image-v3.5-preview`, which answers a
 * prompt with markdown links to PNGs) into three tools:
 *
 *   image_generate     — generate now, save the files, return them inline
 *   image_task         — hand a generation to the background queue and return at once
 *   image_task_status  — read one job or the most recent ones
 *
 * Files land under the working directory (default `outputs/images`), and each
 * one is also committed to the attachment store so the conversation can render
 * it.
 */

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'image-gen'
export const inject = ['tools', 'systemPrompt']

const DEFAULTS = {
  provider: 'cloudbase',
  model: 'hy-image-v3.5-preview',
  outputDir: 'outputs/images',
  timeoutMs: 240000,
  maxCount: 4,
}

/** Aspect hints travel inside the prompt — request-side size fields are ignored by the bridge,
 *  and only the literal `宽高比 W:H` spelling actually changes the output raster. */
const SIZES = {
  square: '宽高比 1:1',
  landscape: '宽高比 16:9',
  portrait: '宽高比 9:16',
  wide: '宽高比 21:9',
  tall: '宽高比 2:3',
}

/** Resolution keywords the model understands; the raster follows them (4K is a 4096px edge). */
const RESOLUTIONS = { '1k': '1K', '2k': '2K', '4k': '4K' }

const STYLES = {
  photo: 'photographic, natural light, sharp focus, high detail',
  anime: 'anime illustration, clean line art, vibrant colors',
  watercolor: 'watercolor painting, soft washes, paper texture',
  oil: 'oil painting, visible brush strokes, rich impasto',
  '3d': '3D render, physically based shading, soft studio lighting',
  flat: 'flat vector illustration, bold shapes, limited palette',
  poster: 'graphic poster design, strong composition, high contrast',
  sketch: 'pencil sketch, cross hatching, monochrome',
}

const MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

let CURRENT = { ...DEFAULTS }

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status })
}

function home() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
}

/* ------------------------------------------------------------------ *
 * Prompt
 * ------------------------------------------------------------------ */

function sizeHint(input) {
  if (!input) return ''
  const key = String(input).trim()
  if (SIZES[key.toLowerCase()]) return SIZES[key.toLowerCase()]
  const explicit = key.match(/^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/)
  if (explicit) {
    const width = Number(explicit[1])
    const height = Number(explicit[2])
    const divisor = width / height
    const ratio = simplifyRatio(divisor)
    return ratio ? `宽高比 ${ratio}，分辨率 ${width}×${height}` : `分辨率 ${width}×${height}`
  }
  return key
}

function simplifyRatio(value) {
  for (let width = 1; width <= 64; width += 1) {
    const height = Math.round(width / value)
    if (height >= 1 && Math.abs(width / height - value) < 0.01) return `${width}:${height}`
  }
  return ''
}

function resolutionHint(input) {
  const key = String(input ?? '').trim().toLowerCase()
  return RESOLUTIONS[key] ?? (key ? String(input).trim() : '')
}

function buildPrompt(input) {
  const parts = [String(input.prompt ?? '').trim()]
  const resolution = resolutionHint(input.resolution)
  if (resolution) parts.push(`分辨率 ${resolution}`)
  const hint = sizeHint(input.size)
  if (hint) parts.push(hint)
  const style = String(input.style ?? '').trim()
  if (style) parts.push(`风格：${STYLES[style.toLowerCase()] ?? style}。`)
  if (input.negative_prompt) parts.push(`避免出现：${String(input.negative_prompt).trim()}。`)
  return parts.filter(Boolean).join('\n')
}

/* ------------------------------------------------------------------ *
 * Model
 * ------------------------------------------------------------------ */

function routeOf(input) {
  const raw = String(input.model ?? '').trim()
  if (!raw) return { provider: CURRENT.provider, model: CURRENT.model }
  if (raw.includes('/')) return { provider: raw.slice(0, raw.indexOf('/')), model: raw.slice(raw.indexOf('/') + 1) }
  return { provider: CURRENT.provider, model: raw }
}

function abortAfter(ms, outer) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(Object.assign(new Error(`生图超时（${Math.round(ms / 1000)} 秒）`), { code: 'IMAGE_TIMEOUT' })), ms)
  timer.unref?.()
  const relay = () => controller.abort(outer?.reason)
  if (outer) {
    if (outer.aborted) relay()
    else outer.addEventListener('abort', relay, { once: true })
  }
  return { signal: controller.signal, dispose() { clearTimeout(timer); outer?.removeEventListener?.('abort', relay) } }
}

async function askModel(ctx, route, prompt, signal) {
  const llm = ctx.get('llm')
  if (!llm?.stream) fail('模型服务不可用', 503)
  const guard = abortAfter(Number(CURRENT.timeoutMs) || DEFAULTS.timeoutMs, signal)
  try {
    let buffer = ''
    const blocks = []
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: 2048,
      signal: guard.signal,
    })
    for await (const chunk of stream) {
      if (!chunk) continue
      if (chunk.type === 'text-delta') buffer += chunk.text ?? ''
      else if (chunk.type === 'block-end' && chunk.block?.type === 'text') blocks.push(chunk.block.text ?? '')
      else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') fail(chunk.reason.failure?.message ?? '生图模型返回错误', 502)
    }
    const reply = (buffer || blocks.join('\n')).trim()
    if (!reply) fail('生图模型没有返回内容', 502)
    return reply
  } finally {
    guard.dispose()
  }
}

/** The bridge answers with markdown links, HTML-escaped ampersands included. */
function imageUrls(reply) {
  const decoded = String(reply ?? '').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
  const found = decoded.match(/https?:\/\/[^\s<>"'`)\]]+/g) ?? []
  const urls = found.map(url => url.replace(/[),.;]+$/, ''))
  return [...new Set(urls)].filter(url => /\.(png|jpe?g|webp|gif)(\?|#|$)/i.test(url) || /aigc|image|\bcos\b/i.test(url))
}

/* ------------------------------------------------------------------ *
 * Bytes
 * ------------------------------------------------------------------ */

async function download(url, signal) {
  let last
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, { signal, redirect: 'follow' })
      if (!response.ok) fail(`下载图片失败 HTTP ${response.status}`, 502)
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (!bytes.length) fail('下载到的图片为空', 502)
      const declared = String(response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      return { bytes, mediaType: mediaTypeOf(declared, bytes) }
    } catch (error) {
      if (error?.status) throw error
      last = error
      if (signal?.aborted) break
      await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)))
    }
  }
  fail(`下载图片失败：${last?.message ?? '未知错误'}`, 502)
}

function mediaTypeOf(declared, bytes) {
  // The signed object behind a `.png` link is really a JPEG, so the bytes decide.
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return 'image/webp'
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return 'image/gif'
  if (MEDIA_TYPES.includes(declared)) return declared
  return 'image/png'
}

function extensionOf(mediaType) {
  return mediaType === 'image/jpeg' ? 'jpg' : mediaType === 'image/webp' ? 'webp' : mediaType === 'image/gif' ? 'gif' : 'png'
}

function dimensionsOf(bytes) {
  try {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes.length > 24) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      return { width: view.getUint32(16), height: view.getUint32(20) }
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      let offset = 2
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) { offset += 1; continue }
        const marker = bytes[offset + 1]
        const length = (bytes[offset + 2] << 8) | bytes[offset + 3]
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: (bytes[offset + 7] << 8) | bytes[offset + 8], height: (bytes[offset + 5] << 8) | bytes[offset + 6] }
        }
        offset += 2 + length
      }
    }
  } catch { /* dimensions are informative only */ }
  return { width: 0, height: 0 }
}

/* ------------------------------------------------------------------ *
 * Files
 * ------------------------------------------------------------------ */

function workingDirectory(ctx, exec) {
  return exec?.agent?.session?.header?.cwd ?? ctx.get('workingDirectory')?.defaultDirectory ?? process.cwd()
}

function targetDir(ctx, exec, requested) {
  const cwd = workingDirectory(ctx, exec)
  if (!requested) return path.resolve(cwd, CURRENT.outputDir)
  return path.isAbsolute(requested) ? path.normalize(requested) : path.resolve(cwd, requested)
}

function fileName(input, sequence, total, extension) {
  const base = String(input.file_name ?? '').trim()
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const suffix = total > 1 ? `-${sequence + 1}` : ''
  if (base) return base.replace(/\.[a-z0-9]+$/i, '') + suffix + '.' + extension
  return `img-${stamp}${suffix}-${randomUUID().slice(0, 6)}.${extension}`
}

async function saveAttachment(ctx, bytes, mediaType, name) {
  try {
    const attachments = ctx.get('attachments')
    if (!attachments?.saveImage) return null
    return await attachments.saveImage({ data: bytes, mediaType, name })
  } catch { return null }
}

/* ------------------------------------------------------------------ *
 * Generation
 * ------------------------------------------------------------------ */

async function produce(ctx, exec, input, signal) {
  const prompt = buildPrompt(input)
  if (!prompt) fail('缺少 prompt')
  const count = Math.min(Math.max(Number(input.count ?? 1) || 1, 1), Number(CURRENT.maxCount) || 4)
  const route = routeOf(input)
  const dir = targetDir(ctx, exec, input.output_dir)
  await fsp.mkdir(dir, { recursive: true })
  const started = Date.now()
  const images = []
  for (let index = 0; index < count; index += 1) {
    const reply = await askModel(ctx, route, prompt, signal)
    const urls = imageUrls(reply)
    if (!urls.length) fail(`生图模型没有返回图片链接：${reply.slice(0, 300)}`, 502)
    for (const url of urls) {
      const { bytes, mediaType } = await download(url, signal)
      let file = path.join(dir, fileName(input, images.length, count, extensionOf(mediaType)))
      try {
        await fsp.writeFile(file, bytes, { flag: 'wx' })
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        file = file.replace(/(\.[a-z0-9]+)$/i, `-${randomUUID().slice(0, 6)}$1`)
        await fsp.writeFile(file, bytes, { flag: 'wx' })
      }
      const attachment = await saveAttachment(ctx, bytes, mediaType, path.basename(file))
      const size = dimensionsOf(bytes)
      images.push({
        path: file,
        name: path.basename(file),
        url,
        mediaType,
        bytes: bytes.length,
        width: attachment?.width ?? size.width,
        height: attachment?.height ?? size.height,
        attachment: attachment
          ? { attachmentId: String(attachment.attachmentId), mediaType: attachment.mediaType, bytes: attachment.bytes, width: attachment.width, height: attachment.height }
          : null,
      })
    }
  }
  return { provider: route.provider, model: `${route.provider}/${route.model}`, prompt, dir, images, elapsedMs: Date.now() - started }
}

/* ------------------------------------------------------------------ *
 * Background queue
 * ------------------------------------------------------------------ */

function jobDir() {
  return path.join(home(), 'image-gen', 'jobs')
}

async function persist(job) {
  try {
    await fsp.mkdir(jobDir(), { recursive: true })
    await fsp.writeFile(path.join(jobDir(), `${job.id}.json`), JSON.stringify(job, null, 2))
  } catch { /* a lost job record must never fail the work itself */ }
}

async function storedJobs(limit) {
  try {
    const names = (await fsp.readdir(jobDir())).filter(name => name.endsWith('.json'))
    const rows = []
    for (const entry of names.slice(-Math.max(1, limit))) {
      try { rows.push(JSON.parse(await fsp.readFile(path.join(jobDir(), entry), 'utf8'))) } catch { /* skip a torn row */ }
    }
    return rows.reverse()
  } catch { return [] }
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

function imageBlocks(value) {
  const images = Array.isArray(value?.images) ? value.images : []
  return images.filter(image => image && image.attachment).map(image => ({ type: 'image', attachment: image.attachment }))
}

function summaryOf(value) {
  const images = Array.isArray(value?.images) ? value.images : []
  const head = `生成 ${images.length} 张图片 · ${value?.model ?? ''}${value?.elapsedMs ? ` · ${(value.elapsedMs / 1000).toFixed(1)}s` : ''}`
  const rows = images.map(image => {
    const size = image.width && image.height ? ` ${image.width}×${image.height}` : ''
    return `- ${image.name}${size} ${Math.round((image.bytes ?? 0) / 1024)}KB`
  })
  return [head, ...rows, value?.dir ? `目录：${value.dir}` : ''].filter(Boolean).join('\n')
}

function jobLines(job) {
  const head = `${job.id} · ${job.status} · ${job.count} 张 · ${job.model}`
  if (job.status === 'done') return [head, ...(job.images ?? []).map(image => `  - ${image.path}`)].join('\n')
  if (job.status === 'failed') return `${head}\n  ! ${job.error}`
  return head
}

/* ------------------------------------------------------------------ *
 * Plugin
 * ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  CURRENT = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) }

  const jobs = new Map()
  let tail = Promise.resolve()
  let stopped = false

  function schedule(work) {
    const run = tail.then(() => {
      if (stopped) fail('插件已停用', 503)
      return work()
    })
    tail = run.catch(() => {})
    return run
  }

  function dispatch(exec, input) {
    const created = new Date().toISOString()
    const id = `img-${created.replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${randomUUID().slice(0, 6)}`
    const job = {
      id,
      status: 'queued',
      prompt: String(input.prompt ?? ''),
      model: (() => { const route = routeOf(input); return `${route.provider}/${route.model}` })(),
      count: Math.min(Math.max(Number(input.count ?? 1) || 1, 1), Number(CURRENT.maxCount) || 4),
      sessionId: exec?.agent?.session?.id ?? null,
      createdAt: created,
      startedAt: null,
      finishedAt: null,
      elapsedMs: null,
      dir: null,
      images: [],
      error: null,
    }
    jobs.set(id, job)
    void persist(job)
    void schedule(async () => {
      job.status = 'running'
      job.startedAt = new Date().toISOString()
      void persist(job)
      try {
        const result = await produce(ctx, exec, input, undefined)
        job.status = 'done'
        job.finishedAt = new Date().toISOString()
        job.elapsedMs = result.elapsedMs
        job.prompt = result.prompt
        job.dir = result.dir
        job.images = result.images
      } catch (error) {
        job.status = 'failed'
        job.finishedAt = new Date().toISOString()
        job.error = error?.message ?? String(error)
      }
      void persist(job)
      ctx.logger?.info?.(`image-gen ${id} ${job.status}`)
    })
    return JSON.parse(JSON.stringify(job))
  }

  ctx.effect(() => {
    void fsp.mkdir(jobDir(), { recursive: true }).catch(() => {})
    return () => { stopped = true; void tail }
  }, 'image-gen queue')

  ctx.systemPrompt.section({
    name: 'tool:image-gen',
    order: 80,
    text: () => `An image generation model is available: ${CURRENT.provider}/${CURRENT.model}. Use image_generate to create images now — it saves files and returns them inline. Use image_task to hand a generation to the background queue and keep working, then read it with image_task_status. Describe subject, composition and mood; size takes square|landscape|portrait|wide|tall or WxH (the model honours the ratio only through the explicit 宽高比 hint this tool adds), resolution takes 1K|2K|4K, style takes photo|anime|watercolor|oil|3d|flat|poster|sketch or free text. Never claim an image exists without a file path returned by a tool.`,
  })

  ctx.tools.register({
    name: 'image_generate',
    description: 'Generate image(s) from a text prompt with the configured image model. Saves the files under the session working directory (default outputs/images) and returns them inline. Chinese and English prompts both work.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', description: 'What the image should show: subject, action, setting, lighting, mood, camera. This is the main control.' },
        size: { type: 'string', description: 'Aspect hint: square, landscape, portrait, wide, tall, or explicit WxH such as 1920x1080.' },
        resolution: { type: 'string', description: 'Output scale keyword the model understands: 1K, 2K or 4K. Omit for the model default (about 1K).' },
        style: { type: 'string', description: 'Look preset: photo, anime, watercolor, oil, 3d, flat, poster, sketch, or free text.' },
        negative_prompt: { type: 'string', description: 'Things to keep out of the image.' },
        count: { type: 'integer', description: 'How many separate generations to run, 1-4.' },
        model: { type: 'string', description: 'Optional route override: provider/model.' },
        output_dir: { type: 'string', description: 'Where to save the files, relative to the working directory or absolute.' },
        file_name: { type: 'string', description: 'Base file name without extension.' },
      },
      required: ['prompt'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_, value) => [{ type: 'text', text: summaryOf(value) }, ...imageBlocks(value)],
    },
    timeoutMs: 900000,
    isConcurrencySafe: () => false,
    execute: (input, exec) => produce(ctx, exec, input ?? {}, exec?.signal),
  })

  ctx.tools.register({
    name: 'image_task',
    description: 'Hand an image generation to the background queue and return a job id immediately, so this conversation can keep working. Read the result later with image_task_status.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', description: 'What the image should show.' },
        size: { type: 'string', description: 'Aspect hint, same values as image_generate.' },
        resolution: { type: 'string', description: 'Output scale keyword: 1K, 2K or 4K.' },
        style: { type: 'string', description: 'Look preset or free text.' },
        negative_prompt: { type: 'string', description: 'Things to keep out of the image.' },
        count: { type: 'integer', description: 'How many separate generations to run, 1-4.' },
        model: { type: 'string', description: 'Optional route override: provider/model.' },
        output_dir: { type: 'string', description: 'Where to save the files.' },
        file_name: { type: 'string', description: 'Base file name without extension.' },
      },
      required: ['prompt'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_, value) => [{ type: 'text', text: `已排队生图任务 ${value.id} · ${value.count} 张 · ${value.model}` }],
    },
    execute: (input, exec) => dispatch(exec, input ?? {}),
  })

  ctx.tools.register({
    name: 'image_task_status',
    description: 'Read the image generation queue: one job by id, or the most recent jobs when no id is given.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Job id returned by image_task.' },
        limit: { type: 'integer', description: 'How many recent jobs to read, default 10.' },
      },
      required: [],
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_, value) => {
        const rows = Array.isArray(value?.jobs) ? value.jobs : []
        if (!rows.length) return [{ type: 'text', text: '没有生图任务。' }]
        return [{ type: 'text', text: rows.map(jobLines).join('\n') }, ...rows.flatMap(imageBlocks)]
      },
    },
    async execute(input) {
      const wanted = String(input?.id ?? '').trim()
      if (wanted) {
        const found = jobs.get(wanted) ?? (await storedJobs(500)).find(row => row.id === wanted)
        if (!found) fail(`未找到生图任务 ${wanted}`, 404)
        return { jobs: [found] }
      }
      const limit = Math.max(1, Math.floor(Number(input?.limit ?? 10) || 10))
      const merged = new Map()
      for (const job of await storedJobs(limit)) merged.set(job.id, job)
      for (const job of jobs.values()) merged.set(job.id, job)
      const rows = [...merged.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      return { jobs: rows.slice(0, limit) }
    },
  })
}
