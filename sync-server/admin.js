const $ = (id) => document.getElementById(id)
const status = (message = '') => { $('status').textContent = message }
const portal = '/login'
let account
let tab = 'devices'
let codeRefresh
let accountLoad = 0

async function api(path, method = 'GET', body) {
  const response = await fetch(portal + '/api/' + path, {
    method,
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  const result = await response.json()
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status })
  return result
}

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text) node.textContent = text
  if (className) node.className = className
  return node
}

async function work(button, callback) {
  button.disabled = true
  status()
  try { await callback() }
  catch (error) { status(error.message) }
  finally { button.disabled = false }
}

function button(label, fn) {
  const node = element('button', label)
  node.type = 'button'
  node.onclick = () => work(node, fn)
  return node
}

function section(label) {
  const panel = element('section', '', 'panel')
  if (label) panel.append(element('h2', label))
  $('content').append(panel)
  return panel
}

function field(form, label, name, type = 'text', value = '') {
  const wrapper = element('label', label)
  const input = element('input')
  input.name = name
  input.type = type
  input.value = value
  wrapper.append(input)
  form.append(wrapper)
  return input
}

function submit(form, label, fn) {
  const action = element('button', label)
  action.type = 'submit'
  form.append(action)
  form.onsubmit = (event) => {
    event.preventDefault()
    void work(action, () => fn(Object.fromEntries(new FormData(form))))
  }
  return action
}

function entry(parent, text, ...buttons) {
  const row = element('div', '', 'row entry')
  row.append(element('span', text), ...buttons)
  parent.append(row)
}

const date = (value) => new Date(value * 1000).toLocaleString()
const expiryLabel = (expires) => expires === null ? '长期有效' : date(expires) + ' 到期'

function expiryFields(form, expiry) {
  const label = element('label', '有效期单位')
  const unit = element('select')
  unit.name = 'expiryUnit'
  for (const [value, text] of [
    ['minutes', '分钟'], ['hours', '小时'], ['days', '天'],
    ['months', '月'], ['years', '年'], ['never', '长期有效'],
  ]) {
    const option = element('option', text)
    option.value = value
    unit.append(option)
  }
  unit.value = expiry.unit
  label.append(unit)
  form.append(label)
  const amount = field(form, '有效期数量', 'expiryAmount', 'number', expiry.amount ?? 1)
  amount.min = '1'
  amount.max = '9999'
  amount.required = true
  const toggleAmount = () => {
    const unlimited = unit.value === 'never'
    amount.disabled = unlimited
    amount.parentElement.hidden = unlimited
  }
  unit.onchange = toggleAmount
  toggleAmount()
}

function expiryValue(values) {
  const unit = values.expiryUnit
  return unit === 'never' ? { unit } : { unit, amount: Number(values.expiryAmount) }
}

const put = (kind, revision, data) => api(kind, 'PUT', { revision, data, operation: crypto.randomUUID() })

async function copyText(text, fallbackNode, label) {
  try {
    await navigator.clipboard.writeText(text)
    status(label + '已复制')
  } catch {
    if (fallbackNode) {
      const range = document.createRange()
      range.selectNodeContents(fallbackNode)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    }
    status('已选中' + label + '，请手动复制')
  }
}

function drawCodes() {
  clearTimeout(codeRefresh)
  const panel = $('pairing-codes')
  if (!panel) return
  panel.replaceChildren()
  panel.hidden = !account?.codes.length
  if (panel.hidden) return
  panel.append(element('h2', '待使用的配对码'))
  for (const code of account.codes) {
    const row = element('div', '', 'row entry pair-result')
    const label = element('output')
    if (code.code) label.append(element('code', code.code))
    label.append(element('span', code.account + ' · ' + expiryLabel(code.expires), 'dim'))
    const actions = []
    if (code.code) actions.push(button('复制配对码', () => copyText(code.code, label.querySelector('code'), '配对码')))
    actions.push(button('作废', async () => {
      await api('revoke-code', 'POST', { id: code.id })
      await refreshCodes()
    }))
    row.append(label, ...actions)
    panel.append(row)
  }
  scheduleCodeRefresh()
}

function scheduleCodeRefresh() {
  clearTimeout(codeRefresh)
  if (tab === 'devices' && account?.codes.length) {
    codeRefresh = setTimeout(() => { void refreshCodes().catch(scheduleCodeRefresh) }, 15000)
  }
}

async function refreshCodes() {
  if (tab !== 'devices' || !account) return
  const expected = ++accountLoad
  let latest
  try { latest = await api('account') }
  catch (error) {
    if (error.status !== 401) throw error
    if (expected === accountLoad) await load()
    return
  }
  if (expected !== accountLoad) return
  const changed = JSON.stringify(account.codes) !== JSON.stringify(latest.codes)
  account = latest
  if (changed) drawCodes()
  else scheduleCodeRefresh()
}

async function devices(uid) {
  const panel = section('生成一次性配对码')
  const form = element('form')
  if (account.admin) {
    const label = element('label', '为账号生成配对码')
    const select = element('select')
    select.name = 'uid'
    for (const user of account.users.filter((item) => item.active)) {
      const option = element('option', user.name)
      option.value = user.id
      option.selected = user.id === (uid ?? account.id)
      select.append(option)
    }
    label.append(select)
    form.append(label)
  }
  expiryFields(form, account.expiry)
  submit(form, '生成配对码', async (values) => {
    const body = { expiry: expiryValue(values) }
    if (account.admin) body.uid = Number(values.uid)
    await api('code', 'POST', body)
    await refreshCodes()
    status('已生成配对码')
  })
  panel.append(form)
  const codes = section()
  codes.id = 'pairing-codes'
  drawCodes()
  const paired = section('已配对设备')
  if (!account.devices.length) paired.append(element('p', '暂无配对设备', 'dim'))
  for (const device of account.devices) {
    entry(paired, device.name + ' · ' + (device.account ?? account.account) + ' · ' + date(device.seen),
      button('撤销', async () => {
        if (!confirm('撤销「' + device.name + '」的同步权限？')) return
        await api('revoke-device', 'POST', { id: device.id })
        await load()
      }))
  }
}

async function users() {
  const panel = section('修改我的密码')
  const form = element('form')
  field(form, '当前密码', 'current', 'password').autocomplete = 'current-password'
  field(form, '新密码（至少 12 个字符）', 'password', 'password').autocomplete = 'new-password'
  submit(form, '保存密码', async (data) => { await api('password', 'POST', data); form.reset(); status('密码已更新') })
  panel.append(form)
  if (!account.admin) return
  const create = section('创建用户')
  const newUser = element('form')
  field(newUser, '账号', 'name').required = true
  field(newUser, '初始密码（至少 12 个字符）', 'password', 'password').autocomplete = 'new-password'
  submit(newUser, '创建', async (data) => { await api('create-user', 'POST', data); await load(); status('账号已创建') })
  create.append(newUser)
  const listing = section('用户')
  for (const user of account.users.filter((item) => item.id !== account.id)) {
    const actions = []
    if (user.active) actions.push(button('生成配对码', async () => {
      tab = 'devices'
      await load(user.id)
    }))
    entry(listing, user.name + ' · ' + (user.active ? '已启用' : '已停用'),
      ...actions, button(user.active ? '停用' : '启用', async () => {
        if (user.active && !confirm('停用该用户并撤销其设备和配对码？')) return
        await api('user-status', 'POST', { uid: user.id, active: !user.active })
        await load()
      }))
    const reset = element('form')
    field(reset, '为 ' + user.name + ' 设置新密码', 'password', 'password').autocomplete = 'new-password'
    submit(reset, '重置密码', async (data) => { await api('password', 'POST', { ...data, uid: user.id }); reset.reset(); status('密码已重置') })
    listing.append(reset)
  }
  const defaults = section('默认配对有效期')
  const config = element('form')
  expiryFields(config, account.expiry)
  submit(config, '保存', async (data) => {
    await api('default-expiry', 'POST', { expiry: expiryValue(data) })
    status('默认有效期已更新')
  })
  defaults.append(config)
}

const platformLabels = { wy: '网易音乐', tx: '企鹅音乐', kg: '酷狗音乐', kw: '酷我音乐', mg: '咪咕音乐' }
const sourceTypeLabels = { songlist: '歌单', topSongs: '排行榜', album: '专辑', search: '搜索' }

function validHttpUrl(value) {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : ''
  } catch {
    return ''
  }
}

function resolveOnlinePlaylistUrl(source, sourceType, syncId) {
  const direct = validHttpUrl(syncId)
  if (direct) return direct
  if (sourceType === 'songlist') {
    if (source === 'wy' && /^\d+$/.test(syncId)) return 'https://music.163.com/playlist?id=' + syncId
    if (source === 'tx' && /^\d+$/.test(syncId)) return 'https://y.qq.com/n/ryqq/playlist/' + syncId
    if (source === 'kg' && /^id_(\d+)$/.test(syncId)) return 'https://www.kugou.com/yy/special/single/' + syncId.slice(3) + '.html'
    if (source === 'kw') {
      const playlist = syncId.match(/^(?:digest-8__)?(\d+)$/)
      if (playlist) return 'https://www.kuwo.cn/playlist_detail/' + playlist[1]
      const album = syncId.match(/^digest-13__(\d+)$/)
      if (album) return 'https://www.kuwo.cn/album_detail/' + album[1]
    }
    if (source === 'mg' && /^\d+$/.test(syncId)) return 'https://music.migu.cn/v3/music/playlist/' + syncId
    return ''
  }
  if (sourceType === 'topSongs') {
    if (source === 'wy' && /^\d+$/.test(syncId)) return 'https://music.163.com/discover/toplist?id=' + syncId
    if (source === 'tx' && /^\d+$/.test(syncId)) return 'https://y.qq.com/n/ryqq/toplist/' + syncId
    if (source === 'kg' && /^\d+$/.test(syncId)) return 'https://www.kugou.com/yy/rank/home/1-' + syncId + '.html'
    return ''
  }
  if (sourceType === 'album') {
    if (source === 'wy' && /^\d+$/.test(syncId)) return 'https://music.163.com/album?id=' + syncId
    if (source === 'tx' && /^[A-Za-z0-9]+$/.test(syncId)) return 'https://y.qq.com/n/ryqq/albumDetail/' + syncId
    return ''
  }
  return ''
}

function playlistLinkInfo(list) {
  const meta = list?.meta
  if (!meta || typeof meta !== 'object') return null
  if (list.type === 'online') {
    const raw = typeof meta.syncId === 'string' ? meta.syncId.trim() : ''
    const syncId = raw.split('###')[0].trim()
    if (!syncId) return null
    const source = typeof meta.source === 'string' ? meta.source : ''
    const sourceType = typeof meta.sourceType === 'string' ? meta.sourceType : 'songlist'
    const label = [platformLabels[source] || source, sourceTypeLabels[sourceType] || '在线歌单'].filter(Boolean).join(' · ')
    const url = resolveOnlinePlaylistUrl(source, sourceType, syncId)
    return { label, value: url || syncId, isUrl: Boolean(url) }
  }
  if (list.type === 'remote' && typeof meta.url === 'string') {
    const url = validHttpUrl(meta.url.trim())
    if (url) return { label: '远程歌单', value: url, isUrl: true }
  }
  return null
}

async function lists() {
  const state = await api('lists')
  const panel = section('我的列表')
  if (!state.data) return panel.append(element('p', '配对桌面端并同步后，歌单会显示在这里。', 'dim'))
  const data = state.data
  async function save() { await put('lists', state.revision, data); await load() }
  for (const list of [data.loveList, data.defaultList, ...data.userList]) {
    const label = list.id === 'love' ? '我喜欢' : list.id === 'default' ? '试听列表' : list.name
    const linkInfo = playlistLinkInfo(list)
    const detail = element('details')
    detail.className = 'entry'
    detail.append(element('summary', label + ' · ' + list.list.length + ' 首' + (linkInfo ? ' · ' + linkInfo.label : '')))
    if (linkInfo) {
      const linkRow = element('div', '', 'row playlist-link')
      const linkBox = element('div', '', 'playlist-link-value')
      linkBox.append(element('span', (linkInfo.isUrl ? '歌单链接' : '歌单来源 ID') + ' · ' + linkInfo.label, 'dim'))
      let valueNode
      if (linkInfo.isUrl) {
        const anchor = element('a', linkInfo.value)
        anchor.href = linkInfo.value
        anchor.target = '_blank'
        anchor.rel = 'noopener noreferrer'
        valueNode = anchor
      } else {
        valueNode = element('code', linkInfo.value)
      }
      linkBox.append(valueNode)
      linkRow.append(linkBox, button(
        linkInfo.isUrl ? '复制链接' : '复制 ID',
        () => copyText(linkInfo.value, valueNode, linkInfo.isUrl ? '歌单链接' : '歌单来源 ID')
      ))
      detail.append(linkRow)
    }
    if (list.type === 'general') {
      const form = element('form')
      field(form, '歌单名称', 'name', 'text', list.name).maxLength = 100
      submit(form, '保存名称', async ({ name }) => { if (!name.trim()) return; list.name = name.trim(); list.meta.updateTime = Date.now(); await save() })
      detail.append(form, button('删除歌单', async () => {
        if (!confirm('删除歌单「' + label + '」？')) return
        data.userList = data.userList.filter((row) => row.id !== list.id)
        await save()
      }))
    }
    for (const song of list.list) {
      const actions = list.type === 'general' || list.type === 'default'
        ? [button('移除', async () => { list.list = list.list.filter((row) => row.id !== song.id); list.meta.songCount = list.list.length; await save() })]
        : []
      entry(detail, song.name + ' · ' + song.singer, ...actions)
    }
    panel.append(detail)
  }
}

function sourceFormToggle(label, form, id) {
  form.id = id
  form.hidden = true
  const toggle = element('button', label)
  toggle.type = 'button'
  toggle.onclick = () => {
    form.hidden = !form.hidden
    toggle.textContent = form.hidden ? label : '收起'
    toggle.setAttribute('aria-expanded', String(!form.hidden))
    if (!form.hidden) form.querySelector('input').focus()
  }
  toggle.setAttribute('aria-controls', id)
  toggle.setAttribute('aria-expanded', 'false')
  return toggle
}

async function sources() {
  const expected = accountLoad
  const state = await api('sources')
  if (expected !== accountLoad) return
  const data = state.data ?? []
  const panel = section()
  const heading = element('div', '', 'row source-heading')
  const form = element('form', '', 'source-form')
  const add = sourceFormToggle('添加音源', form, 'source-create')
  add.className = 'source-primary'
  heading.append(element('h2', '已保存的音源'), add)
  panel.append(heading, form)

  const nameInput = field(form, '名称（可选）', 'name')
  nameInput.placeholder = '留空时读取脚本名称'
  nameInput.maxLength = 512
  field(form, '更新链接', 'url', 'url')
  const script = field(form, '上传 JS 文件', 'script', 'file')
  script.accept = '.js'
  script.parentElement.className = 'source-full'
  form.append(element('p', '填写更新链接或上传 JS 文件，两者都填时使用上传的文件。', 'dim source-full source-hint'))
  async function save(next) { await put('sources', state.revision, next); await load() }
  submit(form, '保存新音源', async ({ name, url, script: file }) => {
    const link = url.trim()
    if (!link && !file.name) throw Error('请填写更新链接或上传 JS 文件')
    if (file.size > 4 * 1024 * 1024) throw Error('音源文件过大')
    const script = file.name ? await file.text() : (await api('source-download', 'POST', { url: link })).script
    await save([...data, { name, url: link, script, enabled: true }])
  }).className = 'source-primary'

  if (!data.length) {
    panel.append(element('p', '暂无音源', 'dim source-empty'))
    return
  }
  const list = element('div', '', 'source-list')
  for (const [index, row] of data.entries()) {
    const item = element('article', '', 'source-card')
    item.setAttribute('aria-label', row.name)
    const summary = element('div', '', 'row source-heading')
    const info = element('div', '', 'source-info')
    info.append(element('strong', row.name), element('span',
      '优先级 ' + (index + 1) + ' · ' + (row.enabled ? '已启用' : '已停用'), 'dim'))
    const actions = element('div', '', 'row source-actions')
    for (const [offset, label] of [[-1, '上移'], [1, '下移']]) {
      const move = button(label, async () => {
        const next = [...data]
        ;[next[index], next[index + offset]] = [next[index + offset], next[index]]
        await save(next)
      })
      move.disabled = !data[index + offset]
      move.className = 'source-order'
      move.setAttribute('aria-label', label + '「' + row.name + '」')
      actions.append(move)
    }

    const update = element('form', '', 'source-form')
    const edit = sourceFormToggle('编辑', update, 'source-edit-' + index)
    actions.append(edit)
    summary.append(info, actions)
    item.append(summary, update)

    field(update, '更新链接', 'url', 'url', row.url)
    const replacement = field(update, '替换 JS 文件（可选）', 'script', 'file')
    replacement.accept = '.js'
    const enabled = field(update, '启用此音源', 'enabled', 'checkbox', '1')
    enabled.checked = row.enabled
    const enabledLabel = enabled.parentElement
    enabledLabel.className = 'source-enabled'
    enabledLabel.prepend(enabled)
    const saveAction = submit(update, '保存修改', async ({ url, enabled, script: file }) => {
      if (file.size > 4 * 1024 * 1024) throw Error('音源文件过大')
      const script = file.size ? await file.text() : row.script
      const next = [...data]
      next[index] = { ...row, url, enabled: Boolean(enabled), script }
      await save(next)
    })
    saveAction.className = 'source-primary'
    const remove = button('删除音源', async () => {
      if (!confirm('删除音源「' + row.name + '」？')) return
      await save(data.filter((_, position) => position !== index))
    })
    remove.className = 'source-remove'
    const footer = element('div', '', 'row source-heading source-full')
    const editActions = element('div', '', 'row source-actions')
    editActions.append(remove, saveAction)
    footer.append(enabledLabel, editActions)
    update.append(footer)
    list.append(item)
  }
  panel.append(list)
}

async function backups() {
  const state = await api('lists')
  const panel = section('歌单备份与恢复')
  const download = button('下载歌单备份', () => {
    const backup = { songlist: { version: 1, data: state.data } }
    const url = URL.createObjectURL(new Blob([JSON.stringify(backup)], { type: 'application/json' }))
    const link = element('a')
    link.href = url
    link.download = 'tidelisten-playlists-' + new Date().toISOString().slice(0, 10) + '.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 30000)
  })
  download.disabled = !state.data
  panel.append(download, element('p', '备份包含当前账号的歌单，可在这里恢复，也可导入汐听桌面版。', 'dim'))
  const form = element('form')
  const file = field(form, '选择歌单备份', 'backup', 'file')
  file.accept = '.json,application/json'
  file.required = true
  submit(form, '恢复歌单', async ({ backup }) => {
    if (backup.size > 24 * 1024 * 1024) throw Error('备份文件过大')
    let data
    try { data = JSON.parse(await backup.text())?.songlist?.data }
    catch { throw Error('备份文件格式有误') }
    if (!data || !Array.isArray(data.userList)) throw Error('备份文件格式有误')
    if (!confirm('用这份备份替换当前账号的歌单？此改动将同步到配对设备。')) return
    await put('lists', state.revision, data)
    await load()
    status('歌单已恢复')
  })
  panel.append(form)
}

async function load(uid) {
  clearTimeout(codeRefresh)
  const expected = ++accountLoad
  let latest
  try { latest = await api('account') }
  catch (error) {
    if (error.status !== 401) throw error
  }
  if (expected !== accountLoad) return
  account = latest
  const title = account ? (account.admin ? '同步管理' : '我的同步') : '账号登录'
  $('page-title').textContent = title
  document.title = '汐听 · ' + title
  $('login').hidden = Boolean(account)
  $('logout').hidden = !account
  $('dashboard').hidden = !account
  if (!account) return
  $('content').replaceChildren()
  for (const node of document.querySelectorAll('[data-tab]')) node.setAttribute('aria-current', String(node.dataset.tab === tab))
  await { devices, users, lists, sources, backups }[tab](uid)
}

for (const node of document.querySelectorAll('[data-tab]')) {
  node.onclick = () => work(node, async () => { tab = node.dataset.tab; await load() })
}
submit($('login'), '登录', async (data) => { await api('login', 'POST', data); $('login').reset(); await load() })
$('logout').onclick = () => work($('logout'), async () => { await api('logout', 'POST', {}); await load() })
load().catch((error) => status(error.message))
