import {chromium} from 'playwright-core'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
const adb = (...args) => execFileSync('adb', ['-e', ...args], {encoding:'utf8',timeout:25000})
const shell = cmd => adb('shell', '-T', cmd)
const browser = await chromium.launch({channel:'chrome',args:[
  '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
  '--disable-features=WebRtcHideLocalIpsWithMdns',
]})
const page = await browser.newPage({viewport:{width:1440,height:820}})
const origin = 'http://127.0.0.1:5173'
let pageErrors = 0
const consoleErrors = []
const failedRequests = []
page.on('pageerror', err => {
  pageErrors++
  consoleErrors.push(`pageerror: ${err.message}`)
})
page.on('console', msg => {
  if (msg.type() === 'error') consoleErrors.push(msg.text())
})
page.on('requestfailed', req => {
  const err = req.failure()?.errorText || 'unknown'
  if (err === 'net::ERR_ABORTED') return
  failedRequests.push(`${req.method()} ${req.url()} (${err})`)
})
await page.addInitScript(() => {
  window.testChannels = []
  const Peer = window.RTCPeerConnection
  window.RTCPeerConnection = class extends Peer {
    constructor(...args) {
      super(...args)
      const channels = []
      window.testChannels.push(channels)
      this.addEventListener('datachannel', e => channels.push(e.channel.label))
    }
  }
})
try {
  await page.goto(origin+'/dlna.html')
  await page.evaluate(async () => {
    const fake = await navigator.mediaDevices.getUserMedia({audio:true})
    fake.getTracks().forEach(track => track.stop())
  })
  await page.goto(origin+'/?dlna=paired')
  const code = page.locator('#pairing-code-value')
  await page.waitForFunction(() => document.querySelector('#pairing-code-value')?.textContent?.length===6, null,{timeout:12000})
  const grant = await code.textContent()
  assert.ok(/^[A-Z0-9]{6}$/.test(grant))
  shell('am force-stop org.castman')
  shell('run-as org.castman mkdir -p files')
  execFileSync('adb',['-e','shell','-T','run-as org.castman tee files/emulator-pair.code >/dev/null'],{input:grant})
  shell('am start -n org.castman/.ui.MainActivity')
  console.log('grant submitted')
  await page.locator('#btn-standby-start-cast').click({timeout:20000})
  console.log('standby accepted')
  await page.locator('#cast-view').waitFor({state:'visible',timeout:22000})
  console.log('cast view ready')
  await page.waitForFunction(() => document.body.dataset.dlna === 'ready',null,{timeout:10000})
  const phone = command => shell('CLASSPATH=/data/local/tmp/castman-controller.jar app_process / Controller '+command).trim()
  const frame = page.frameLocator('#paired-dlna')
  const button = name => frame.getByRole('button',{name,exact:true})
  const stats = frame.locator('#stats')
  const metric = () => stats.evaluate(el => JSON.parse(el.dataset.metrics || 'null'))
  const waitMedia = async (low, high) => {
    for (let i=0; i<100; i++) {
      const m = await metric()
      if (m && m.pos >= low && m.pos <= high && m.drawn && m.peak > 0) {
        assert.equal(m.kind, '206')
        console.log('Web', m.pos.toFixed(2), 'frames',m.drawn,'audio',m.peak.toFixed(3),'ranges',m.requests)
        return m
      }
      await page.waitForTimeout(200)
    }
    throw Error('Media clock timeout')
  }
  const state = async (expected, pos) => {
    for (let i=0;i<12;i++) {
      const value = phone('status')
      const [actual,time,total] = value.split(' ')
      if (actual === expected && (!pos || time===pos)) {
        console.log('DLNA',value)
        if (expected !== 'STOPPED') assert.equal(total,'00:34:15')
        return time
      }
      await page.waitForTimeout(200)
    }
    throw Error('Feedback timeout: '+expected)
  }
  await state('STOPPED')
  assert.equal(phone('scpd'), 'OK')
  assert.equal(phone('load'),'OK')
  await waitMedia(2,20)
  await state('PLAYING')
  assert.ok((await frame.locator('#status').textContent()).includes('CastMan Stage5 测试视频'))
  assert.equal(phone('vol 40'), 'OK')
  assert.equal(phone('getvol'), '40')
  await page.waitForFunction(() => {
    const f = document.querySelector('#paired-dlna')?.contentDocument
    const m = JSON.parse(f?.querySelector('#stats')?.dataset?.metrics || 'null')
    return m && m.volume === 40 && m.muted === false
  }, null, {timeout: 4000})
  assert.equal(phone('mute 1'), 'OK')
  assert.equal(phone('getmute'), '1')
  await page.waitForFunction(() => {
    const f = document.querySelector('#paired-dlna')?.contentDocument
    const m = JSON.parse(f?.querySelector('#stats')?.dataset?.metrics || 'null')
    return m && m.muted === true
  }, null, {timeout: 4000})
  assert.equal(phone('mute 0'), 'OK')
  assert.equal(phone('vol 100'), 'OK')
  assert.ok(await page.evaluate(() => window.testChannels.some(group =>
    group.includes('nc.control') && group.includes('debug.dlna.av1'))))
  console.log('Shared PeerConnection confirmed')
  if (process.env.RELAY_SCREENSHOT) await page.screenshot({path:process.env.RELAY_SCREENSHOT})
  phone('Pause')
  await button('继续').waitFor()
  const frozen = await state('PAUSED_PLAYBACK')
  await page.waitForTimeout(1100)
  await state('PAUSED_PLAYBACK',frozen)
  phone('Seek 00:01:45')
  await state('PAUSED_PLAYBACK','00:01:45')
  assert.equal(await frame.getByRole('slider', {name:'播放进度'}).inputValue(),'105')
  phone('Play')
  await waitMedia(106,115)
  await state('PLAYING')
  await button('暂停').click()
  await state('PAUSED_PLAYBACK')
  await frame.getByRole('slider', {name:'播放进度'}).evaluate(el => {
    el.value = '312'
    el.dispatchEvent(new Event('change'))
  })
  await state('PAUSED_PLAYBACK','00:05:12')
  await button('继续').click()
  await waitMedia(313,325)
  await state('PLAYING')
  phone('Seek 00:00:18')
  await waitMedia(19,30)
  await state('PLAYING')
  await page.setViewportSize({width:390,height:844})
  await frame.getByRole('slider', {name:'播放进度'}).evaluate(el => {
    el.value = '75'
    el.dispatchEvent(new Event('change'))
  })
  await waitMedia(76,85)
  await state('PLAYING')
  assert.ok(await frame.locator('body').evaluate(el => el.scrollWidth <= el.ownerDocument.documentElement.clientWidth))
  if (process.env.RELAY_NARROW_SCREENSHOT) await page.screenshot({path:process.env.RELAY_NARROW_SCREENSHOT})
  await page.setViewportSize({width:1440,height:820})
  // A second SetAVTransportURI must replace the active channel and reset the media clock.
  assert.equal(phone('load'),'OK')
  await waitMedia(1,15)
  await state('PLAYING')
  phone('Stop')
  await page.locator('#paired-dlna').waitFor({state:'detached',timeout:6000})
  await state('STOPPED')
  assert.equal(phone('Play'),'OK')
  await waitMedia(1,20)
  await button('停止').click()
  await state('STOPPED')
  await page.locator('#btn-launcher-stop-cast').click()
  await page.locator('#btn-standby-start-cast').waitFor()
  await page.waitForTimeout(1500)
  assert.throws(() => phone('status'),e=>e.stdout?.includes('ERROR discover SocketTimeoutException'))
  console.log('Receiver removed after session ended')
  await page.locator('#btn-standby-unpair').click()
  await page.locator('#btn-unpair-confirm').click()
  await code.waitFor()
  assert.equal(pageErrors, 0, `Unexpected page errors: ${consoleErrors.join('; ')}`)
  assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join('; ')}`)
  assert.equal(failedRequests.length, 0, `Unexpected failed requests: ${failedRequests.join('; ')}`)
  console.log('Paired session verified')
} catch(e) {
  console.log(e.name, e.stdout?.toString().slice(0,60), e.stack.split('\n').find(line=>line.includes('paired.mjs:')))
  if (consoleErrors.length) console.log('Console errors:', consoleErrors)
  if (failedRequests.length) console.log('Failed requests:', failedRequests)
  if (await page.locator('#paired-dlna').count()) console.log(await page.frameLocator('#paired-dlna').locator('output').allTextContents())
  console.log(await page.evaluate(()=>[...document.querySelectorAll('button')].filter(b=>b.offsetWidth).map(b=>b.id)))
  // Never capture a pairing QR or grant on failure.
  process.exitCode=1
} finally {
  await browser.close()
  shell('run-as org.castman rm -f files/emulator-pair.code')
}
