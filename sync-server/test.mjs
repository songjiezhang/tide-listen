import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { once } from 'node:events'
import { runInNewContext } from 'node:vm'

const folder = mkdtempSync(join(tmpdir(), 'tide-sync-'))
const port = 17900 + Math.floor(Math.random() * 1000)
const url = 'http://127.0.0.1:' + port
const env = {
  ...process.env, SYNC_LOCAL_TEST: '1', SYNC_PORT: String(port), SYNC_BIND: '127.0.0.1',
  SYNC_PUBLIC_URL: url, SYNC_DATA: folder, SYNC_KEY_FILE: join(folder, 'secret', 'key'),
}
const app = fileURLToPath(new URL('server.mjs', import.meta.url))
const setup = spawnSync(process.execPath, [app, 'init', 'owner'], {
  env, input: 'Test-Owner-Password-001\n', encoding: 'utf8',
})
assert.equal(setup.status, 0, setup.stderr)
const child = spawn(process.execPath, [app], { env, stdio: 'inherit' })

async function request(path, settings = {}) {
  const { method = 'GET', body, cookie, token, status = 200, origin = url, signal } = settings
  const response = await fetch(url + path, {
    method, signal, headers: {
      ...(cookie ? { cookie } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'content-type': 'application/json', origin } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await response.text()
  assert.equal(response.status, status, path + ' ' + text)
  return { data: response.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : text,
    cookie: response.headers.get('set-cookie')?.split(';')[0] }
}
const post = (path, body, options = {}) => request(path, { ...options, method: 'POST', body })
const login = async (name, password, status = 200) =>
  (await post('/login/api/login', { name, password }, { status })).cookie
const addCode = async (cookie, body = {}) =>
  (await post('/login/api/code', body, { cookie, status: 201 })).data
const pair = async (code, name, status = 201) => (await post('/api/v1/pair', { code, name }, { status })).data
const put = (kind, token, revision, data, status = 200, operation = randomUUID()) =>
  request('/api/v1/' + kind, { method: 'PUT', token, body: { revision, data, operation }, status })
const info = (token, kind) => request('/api/v1/' + kind, { token })
const library = {
  defaultList: { id: 'default', name: 'default', type: 'default', meta: {}, list: [] },
  loveList: { id: 'love', name: 'love', type: 'default', meta: {}, list: [] },
  userList: [
    { id: 'commute', name: '沿海公路', type: 'general', meta: {}, list: [
      { id: 'tx_1', name: '海潮', singer: '示例', meta: { source: 'tx' } },
      { id: 'tx_2', name: '晚风', singer: '示例', meta: { source: 'tx' } },
    ] },
    { id: 'online-1', name: '精选在线歌单', type: 'online', meta: {
      extensionId: 'online-metadata', source: 'wy', sourceType: 'songlist', syncId: '2884035',
    }, list: [
      { id: 'wy_1', name: '星夜', singer: '示例', meta: { source: 'wy' } },
    ] },
  ],
}
try {
  let started = false
  for (let attempt = 0; attempt < 60; attempt++) {
    try { await request('/health'); started = true; break } catch { await sleep(100) }
  }
  assert(started)
  for (const redirectPath of ['/', '/admin', '/admin/']) {
    const redirect = await fetch(url + redirectPath, { redirect: 'manual' })
    assert.equal(redirect.status, 303, redirectPath)
    assert.equal(redirect.headers.get('location'), '/login', redirectPath)
  }
  const { data: loginHtml } = await request('/login')
  assert.match(loginHtml, /汐听/)
  assert.match(loginHtml, /rel="icon".*href="\/favicon\.png"/)
  assert.match(loginHtml, /href="\/login\/site\.css"/)
  assert.match(loginHtml, /src="\/login\/admin\.js"/)
  const { data: adminJs } = await request('/login/admin.js')
  const helperStart = adminJs.indexOf('const platformLabels')
  const helperEnd = adminJs.indexOf('async function lists()')
  assert(helperStart >= 0 && helperEnd > helperStart, 'playlistLinkInfo helper present in admin.js')
  const linkSandbox = { URL }
  runInNewContext(adminJs.slice(helperStart, helperEnd) + '\nglobalThis.playlistLinkInfo = playlistLinkInfo;', linkSandbox)
  for (const [sample, expectedValue, expectedIsUrl] of [
    [{ type: 'online', meta: { source: 'wy', sourceType: 'songlist', syncId: '2884035' } }, 'https://music.163.com/playlist?id=2884035', true],
    [{ type: 'online', meta: { source: 'wy', sourceType: 'topSongs', syncId: '19723756' } }, 'https://music.163.com/discover/toplist?id=19723756', true],
    [{ type: 'online', meta: { source: 'wy', sourceType: 'album', syncId: '34567' } }, 'https://music.163.com/album?id=34567', true],
    [{ type: 'online', meta: { source: 'wy', sourceType: 'search', syncId: '123456' } }, '123456', false],
    [{ type: 'online', meta: { source: 'wy', sourceType: 'songlist', syncId: 'https://music.163.com/playlist?id=123###SECRET' } }, 'https://music.163.com/playlist?id=123', true],
    [{ type: 'online', meta: { source: 'tx', sourceType: 'songlist', syncId: '9049708230' } }, 'https://y.qq.com/n/ryqq/playlist/9049708230', true],
    [{ type: 'online', meta: { source: 'tx', sourceType: 'topSongs', syncId: '26' } }, 'https://y.qq.com/n/ryqq/toplist/26', true],
    [{ type: 'online', meta: { source: 'tx', sourceType: 'album', syncId: '123456' } }, 'https://y.qq.com/n/ryqq/albumDetail/123456', true],
    [{ type: 'online', meta: { source: 'tx', sourceType: 'album', syncId: '001ABC' } }, 'https://y.qq.com/n/ryqq/albumDetail/001ABC', true],
    [{ type: 'online', meta: { source: 'kg', sourceType: 'songlist', syncId: 'id_12345' } }, 'https://www.kugou.com/yy/special/single/12345.html', true],
    [{ type: 'online', meta: { source: 'kg', sourceType: 'songlist', syncId: '55667788' } }, '55667788', false],
    [{ type: 'online', meta: { source: 'kg', sourceType: 'topSongs', syncId: '8888' } }, 'https://www.kugou.com/yy/rank/home/1-8888.html', true],
    [{ type: 'online', meta: { source: 'kw', sourceType: 'songlist', syncId: 'digest-8__987654' } }, 'https://www.kuwo.cn/playlist_detail/987654', true],
    [{ type: 'online', meta: { source: 'kw', sourceType: 'songlist', syncId: 'digest-13__456789' } }, 'https://www.kuwo.cn/album_detail/456789', true],
    [{ type: 'online', meta: { source: 'mg', sourceType: 'songlist', syncId: '112233' } }, 'https://music.migu.cn/v3/music/playlist/112233', true],
    [{ type: 'online', meta: { source: 'wy', sourceType: 'songlist', syncId: 'javascript:alert(1)' } }, 'javascript:alert(1)', false],
    [{ type: 'remote', meta: { url: 'https://example.com/list.json' } }, 'https://example.com/list.json', true],
    [{ type: 'general', meta: {} }, null, false],
  ]) {
    const resolved = linkSandbox.playlistLinkInfo(sample)
    if (expectedValue === null) assert.equal(resolved, null)
    else {
      assert.equal(resolved.value, expectedValue, JSON.stringify(sample))
      assert.equal(resolved.isUrl, expectedIsUrl, JSON.stringify(sample))
    }
  }
  const favicon = await fetch(url + '/favicon.png')
  assert.equal(favicon.status, 200)
  assert.equal(favicon.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await favicon.arrayBuffer()), readFileSync(new URL('./favicon.png', import.meta.url)))
  await request('/admin/api/account', { status: 404 })
  await post('/admin/api/login', { name: 'owner', password: 'Test-Owner-Password-001' }, { status: 404 })
  await request('/login/api/account', { status: 401 })

  const ownerPassword = 'Test-Owner-Password-001'
  const memberPassword = 'Test-Member-Password-002'
  await post('/login/api/login', { name: 'owner', password: ownerPassword }, { status: 403, origin: 'http://invalid.example' })
  const owner = await login('owner', ownerPassword)
  await post('/login/api/create-user', { name: 'member', password: memberPassword }, { cookie: owner, status: 201 })
  const adminAccount = () => request('/login/api/account', { cookie: owner })
  assert.equal((await adminAccount()).data.admin, true)
  const memberId = (await adminAccount()).data.users.find((user) => user.name === 'member').id
  const user = await login('member', memberPassword)
  const userAccount = (await request('/login/api/account', { cookie: user })).data
  assert.equal(userAccount.admin, false)
  assert.deepEqual(userAccount.users, [])
  await post('/login/api/default-expiry', { expiry: { unit: 'never' } }, { cookie: user, status: 403 })
  await post('/login/api/create-user', { name: 'other', password: memberPassword }, { cookie: user, status: 403 })
  await post('/login/api/user-status', { uid: memberId, active: false }, { cookie: user, status: 403 })

  const db = new DatabaseSync(join(folder, 'sync.sqlite'))
  db.prepare('INSERT INTO settings VALUES(?,?)').run('pairMinutes', 27)
  assert.deepEqual((await adminAccount()).data.expiry, { unit: 'minutes', amount: 27 })
  const desktopCode = await addCode(owner, { uid: memberId })
  const createdForMember = (await adminAccount()).data.codes.find((row) => row.code === desktopCode.code)
  assert.equal(createdForMember.uid, memberId)
  assert.equal(createdForMember.account, 'member')
  assert.equal((await request('/login/api/account', { cookie: user })).data.codes[0].code, desktopCode.code)
  const ciphertext = db.prepare('SELECT value FROM code_secrets WHERE code_id=?').get(createdForMember.id).value
  assert(!ciphertext.includes(desktopCode.code))
  const desktop = await pair(desktopCode.code, 'Windows')
  assert.equal(db.prepare('SELECT value FROM code_secrets WHERE code_id=?').get(createdForMember.id), undefined)
  assert.equal((await adminAccount()).data.codes.some((row) => row.id === createdForMember.id), false)
  assert.equal(desktop.account, 'member')
  assert(desktopCode.expires - Date.now() / 1000 > 26 * 60)
  await pair(desktopCode.code, 'Reuse', 400)
  const expiring = await addCode(owner, { uid: memberId, minutes: 1 })
  db.prepare('UPDATE codes SET expires=0 WHERE code=?').run(createHash('sha256').update(expiring.code).digest('hex'))
  await pair(expiring.code, 'Expired', 400)

  for (const [unit, min, max] of [
    ['minutes', 60, 60], ['hours', 3600, 3600], ['days', 86400, 86400],
    ['months', 28 * 86400, 31 * 86400], ['years', 365 * 86400, 366 * 86400],
  ]) {
    const before = Math.floor(Date.now() / 1000)
    const { expires } = await addCode(owner, { expiry: { unit, amount: 1 } })
    const after = Math.floor(Date.now() / 1000)
    assert(expires >= before + min && expires <= after + max, 'expiry for ' + unit)
  }
  for (const expiry of [{ unit: 'weeks', amount: 1 }, { unit: 'days', amount: 0 }, { unit: 'hours', amount: 1.5 }]) {
    await post('/login/api/code', { expiry }, { cookie: owner, status: 400 })
  }
  const newDefault = { unit: 'never' }
  await post('/login/api/default-expiry', { expiry: newDefault }, { cookie: owner })
  assert.deepEqual((await adminAccount()).data.expiry, newDefault)
  const pending = await addCode(user, { uid: (await adminAccount()).data.id })
  assert.equal(pending.expires, null)
  const active = (await request('/login/api/account', { cookie: user })).data.codes
  assert.equal(active.length, 1)
  assert.equal(active[0].expires, null)
  assert.equal(active[0].uid, memberId)
  assert.equal(active[0].code, pending.code)
  assert.equal((await adminAccount()).data.codes.find((row) => row.id === active[0].id).code, undefined)
  const phone = await pair(pending.code, 'Android')
  await pair(pending.code, 'Reuse unlimited', 400)

  const unneeded = await addCode(user)
  const unused = (await request('/login/api/account', { cookie: user })).data.codes
  assert.equal(unused.length, 1)
  await post('/login/api/revoke-code', { id: unused[0].id }, { cookie: user })
  await pair(unneeded.code, 'Revoked code', 400)
  assert.equal(db.prepare('SELECT value FROM code_secrets WHERE code_id=?').get(unused[0].id), undefined)
  const car = await pair((await addCode(user, { expiry: { unit: 'hours', amount: 2 } })).code, 'Android-Car')
  assert.equal(phone.library, desktop.library)
  assert.equal((await info(car.token, 'lists')).data.revision, 0)
  await request('/api/v1/changes?lists=0', { status: 401 })
  await request('/api/v1/changes?lists=invalid', { token: car.token, status: 400 })
  assert.deepEqual((await info(car.token, 'changes?lists=-1')).data, { lists: 0 })
  const wrongAccount = await pair((await addCode(owner)).code, 'Admin device')
  const controller = new AbortController()
  const otherAccount = request('/api/v1/changes?lists=0', { token: wrongAccount.token, signal: controller.signal })
  const changing = info(car.token, 'changes?lists=0&sources=0')
  await sleep(75)
  const operation = randomUUID()
  assert.equal((await put('lists', desktop.token, 0, library, 200, operation)).data.revision, 1)
  assert.deepEqual((await changing).data, { lists: 1, sources: 0 })
  assert.equal(await Promise.race([otherAccount.then(() => false), sleep(120, true)]), true)
  controller.abort()
  await assert.rejects(otherAccount, { name: 'AbortError' })
  assert.equal((await put('lists', desktop.token, 0, library, 200, operation)).data.revision, 1)
  assert.equal((await put('lists', desktop.token, 1, library)).data.revision, 1)
  assert.deepEqual((await info(phone.token, 'lists')).data.data, library)
  assert.deepEqual((await info(car.token, 'lists')).data.data, library)
  const webLists = (await request('/login/api/lists', { cookie: user })).data.data
  assert.equal(webLists.userList[1].meta.syncId, '2884035')
  const amended = structuredClone(library)
  amended.loveList.list.push(amended.userList[0].list[1])
  await put('lists', phone.token, 1, amended)
  await put('lists', car.token, 1, library, 409)
  assert.deepEqual((await info(car.token, 'lists')).data.data, amended)
  assert.equal((await request('/login/api/lists', { cookie: owner })).data.data, null)
  const forbidden = [
    'file:///script.js', 'http://localhost/source.js', 'http://127.0.0.1/source.js',
    'http://[::1]/source.js', 'http://169.254.1.10/source.js', 'http://168.63.129.16/source.js',
  ]
  await post('/login/api/source-download', { url: forbidden[0] }, { status: 401 })
  await post('/login/api/source-download', { url: forbidden[0] }, { cookie: user, origin: 'https://invalid.example', status: 403 })
  for (const url of forbidden) {
    await post('/login/api/source-download', { url }, { cookie: user, status: 400 })
  }

  const sources = [
    { script: '/**\n * @name 脚本自带名称\n */\nconst test = "test-fixture-js"', url: 'https://example.com/test.js', enabled: true },
    { name: '手动名称', script: '/* @name 内置名称 */\nconst test = 2', url: '', enabled: false },
    { name: '', script: 'const test = 3', url: 'https://example.com/fallback-name.js', enabled: true },
  ]
  const sourceChange = info(phone.token, 'changes?lists=2&sources=0')
  await sleep(75)
  await put('sources', desktop.token, 0, sources)
  assert.deepEqual((await sourceChange).data, { lists: 2, sources: 1 })
  const transferred = (await info(car.token, 'sources')).data.data
  assert.equal(transferred[0].script, sources[0].script)
  assert.deepEqual(transferred.map((source) => source.name), ['脚本自带名称', '手动名称', 'fallback-name'])
  const encrypted = db.prepare("SELECT data FROM libraries WHERE kind='sources'").get().data
  assert(!encrypted.includes('test-fixture-js') && !encrypted.includes('example.com'))
  db.close()
  await post('/login/api/revoke-device', { id: car.device }, { cookie: user })
  await request('/api/v1/lists', { token: car.token, status: 401 })
  await post('/login/api/user-status', { uid: memberId, active: false }, { cookie: owner })
  await request('/api/v1/lists', { token: desktop.token, status: 401 })
  await request('/login/api/account', { cookie: user, status: 401 })
  console.log('PASS 统一登录入口、权限隔离、歌单链接保留、代用户配对、配对码加密与单次使用、按账号推送歌单和音源版本')
} finally {
  child.kill()
  await once(child, 'exit')
  rmSync(folder, { recursive: true, force: true })
}
