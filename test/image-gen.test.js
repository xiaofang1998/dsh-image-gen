import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4, 0, 0, 0, 3])

const URL_A = 'https://aigc-output-image.example.com/a/hy_image-aaa_0.png?q-sign-algorithm=sha1&amp;q-ak=AKID&amp;q-signature=deadbeef'
const URL_B = 'https://aigc-output-image.example.com/a/hy_image-bbb_0.png?q-sign-algorithm=sha1&amp;q-ak=AKID&amp;q-signature=cafebabe'

/** Two links to one image, then a second image, exactly as the bridge answers. */
const REPLY = `![生成的图片](<${URL_A}>)\n\n[打开原图](<${URL_A}>)\n\n![生成的图片](<${URL_B}>)`

async function fixture(t, { reply = REPLY, download } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-image-gen-'))
  const previousHome = process.env.DSH_HOME
  const previousFetch = globalThis.fetch
  process.env.DSH_HOME = path.join(cwd, '.dsh')
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    globalThis.fetch = previousFetch
    fs.rmSync(cwd, { recursive: true, force: true })
  })
  const tools = new Map()
  const sections = []
  const calls = []
  const saved = []
  const disposers = []
  let downloads = 0
  globalThis.fetch = async url => {
    downloads += 1
    if (download) return download(url)
    return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
  }
  const llm = {
    async *stream(request) {
      calls.push(request)
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctx = {
    get(service) {
      if (service === 'llm') return llm
      if (service === 'workingDirectory') return { defaultDirectory: cwd }
      if (service === 'attachments') {
        return {
          async saveImage({ data, mediaType, name }) {
            saved.push({ mediaType, name })
            return { attachmentId: `att-${saved.length}`, mediaType, bytes: data.length, width: 1024, height: 768, name }
          },
        }
      }
      return undefined
    },
    tools: { register: tool => tools.set(tool.name, tool) },
    systemPrompt: { section: section => sections.push(section) },
    effect(fn) { disposers.push(fn()) },
    logger: { info() {}, warn() {} },
  }
  const { apply } = await import(`../index.js?cwd=${encodeURIComponent(cwd)}`)
  apply(ctx, {})
  t.after(() => { for (const dispose of disposers.splice(0)) dispose?.() })
  const exec = { agent: { session: { id: 'session', header: { cwd } } }, signal: new AbortController().signal }
  return {
    cwd, calls, saved, sections, tools, exec, downloads: () => downloads,
    generate: args => tools.get('image_generate').execute(args, exec),
    task: args => tools.get('image_task').execute(args, exec),
    status: args => tools.get('image_task_status').execute(args, exec),
  }
}

test('image_generate saves every distinct image and returns it inline', async t => {
  const f = await fixture(t)
  const result = await f.generate({ prompt: '一只在雪地里的红狐狸', size: 'landscape', resolution: '2K', style: 'photo' })
  assert.equal(result.images.length, 2)
  assert.equal(f.downloads(), 2)
  for (const image of result.images) {
    assert.ok(fs.existsSync(image.path), image.path)
    assert.equal(path.dirname(image.path), path.join(f.cwd, 'outputs', 'images'))
    assert.equal(fs.statSync(image.path).size, PNG.length)
    assert.equal(image.mediaType, 'image/png')
    assert.equal(image.width, 1024)
    assert.equal(image.attachment.attachmentId.startsWith('att-'), true)
    assert.equal(image.url.includes('&amp;'), false)
  }
  assert.equal(result.model, 'cloudbase/hy-image-v3.5-preview')
  const sent = f.calls[0].messages[0].content[0].text
  assert.match(sent, /宽高比 16:9/)
  assert.match(sent, /分辨率 2K/)
  assert.match(sent, /photographic/)
  assert.equal(f.calls[0].provider, 'cloudbase')
  assert.equal(f.calls[0].model, 'hy-image-v3.5-preview')
  const blocks = f.tools.get('image_generate').output.render({}, result)
  assert.equal(blocks[0].type, 'text')
  assert.equal(blocks.filter(block => block.type === 'image').length, 2)
  assert.match(f.sections[0].text(), /image_generate/)
})

test('image_generate honours count, model override and file name', async t => {
  const f = await fixture(t, { reply: `![生成的图片](<${URL_A}>)` })
  const result = await f.generate({ prompt: 'cat', count: 2, model: 'cloudbase/hy-image-v3.5-preview', file_name: 'cover.png' })
  assert.equal(f.calls.length, 2)
  assert.deepEqual(result.images.map(image => image.name), ['cover-1.png', 'cover-2.png'])
  assert.equal(result.provider, 'cloudbase')
})

test('an image answer without a link is reported, not silently saved', async t => {
  const f = await fixture(t, { reply: '抱歉，无法生成。' })
  await assert.rejects(f.generate({ prompt: 'cat' }), /没有返回图片链接/)
  assert.equal(f.cwd.includes('dsh-image-gen-'), true)
  assert.deepEqual(f.saved, [])
})

test('image_task runs in the background and is readable afterwards', async t => {
  const f = await fixture(t)
  const queued = await f.task({ prompt: '城市夜景', size: 'portrait' })
  assert.equal(queued.status, 'queued')
  assert.match(queued.id, /^img-/)
  let job
  for (let attempt = 0; attempt < 100; attempt += 1) {
    job = (await f.status({ id: queued.id })).jobs[0]
    if (job.status === 'done' || job.status === 'failed') break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(job.status, 'done')
  assert.equal(job.images.length, 2)
  assert.ok(fs.existsSync(job.images[0].path))
  const recent = await f.status({})
  assert.equal(recent.jobs[0].id, queued.id)
  assert.equal(f.tools.get('image_task_status').output.render({}, recent)[0].type, 'text')
})

test('a failed background job keeps its error and leaves the queue usable', async t => {
  const f = await fixture(t, { reply: 'no image here' })
  const queued = await f.task({ prompt: 'cat' })
  let job
  for (let attempt = 0; attempt < 100; attempt += 1) {
    job = (await f.status({ id: queued.id })).jobs[0]
    if (job.status === 'failed') break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(job.status, 'failed')
  assert.match(job.error, /没有返回图片链接/)
  await assert.rejects(f.status({ id: 'img-missing' }), /未找到生图任务/)
})

test('a flaky image download is retried instead of losing the generation', async t => {
  let attempts = 0
  const f = await fixture(t, {
    reply: `![生成的图片](<${URL_A}>)`,
    download: async () => {
      attempts += 1
      if (attempts < 3) throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
    },
  })
  const result = await f.generate({ prompt: 'cat' })
  assert.equal(result.images.length, 1)
  assert.equal(attempts, 3)
})
