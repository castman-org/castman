import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createServer } from 'vite'

const mode = process.argv[2] ?? 'bili'
if (!['fixture', 'bili', 'dlna'].includes(mode)) throw Error('Expected fixture, bili or dlna')
const av = process.argv.includes('--av')
const key = randomUUID()
const adb = (cmd, input) => execFileSync('adb', ['-e', 'shell', '-T', cmd], {
  input, timeout: 20000, stdio: ['pipe','pipe','pipe'],
})
const app = (cmd, input) => adb('run-as org.castman ' + cmd, input)
app('mkdir -p files')
let androidMode = mode
if (mode === 'fixture') {
  const fixturePath = process.argv[3]
  if (fixturePath.endsWith('.m3u8')) {
    androidMode = 'hls-fixture'
    const dir = dirname(fixturePath)
    app('sh -c "rm -rf files/hls && mkdir -p files/hls"')
    for (const name of readdirSync(dir)) {
      if (/\.(m3u8|ts|m4s|mp4)$/i.test(name)) {
        app('tee files/hls/' + name + ' >/dev/null', readFileSync(join(dir, name)))
      }
    }
  } else if (statSync(fixturePath).size > 4 * 1024 * 1024) {
    execFileSync('adb', ['-e', 'push', fixturePath, '/data/local/tmp/castman-fixture.mp4'])
    app('cp /data/local/tmp/castman-fixture.mp4 files/relay.mp4')
    adb('rm -f /data/local/tmp/castman-fixture.mp4')
  } else {
    app('tee files/relay.mp4 >/dev/null', readFileSync(fixturePath))
  }
}

let busy = false
const server = await createServer({
  root: 'web',
  server: {host:'127.0.0.1', port:5175, strictPort:true, cors:false},
  plugins: [{
    name:'emulator-offer',
    configureServer(dev) {
      dev.middlewares.use('/relay-offer', async (req, res) => {
        if (req.method !== 'POST' || req.headers.authorization !== key ||
            req.headers.host !== '127.0.0.1:5175' || busy) {
          res.writeHead(403).end()
          return
        }
        busy = true
        try {
          let offer = ''
          for await (const chunk of req) {
            offer += chunk
            if (offer.length > 32768) throw Error()
          }
          adb('am force-stop org.castman')
          app('rm -f files/relay.answer')
          app('tee files/relay.offer >/dev/null', offer)
          adb('am start -n org.castman/.poc.RelayActivity --es mode ' + androidMode + ' --ez av ' + av)
          for (let i=0; i<50; i++) {
            await wait(300)
            const answer = app('sh -c "if test -f files/relay.answer; then cat files/relay.answer; fi"')
            if (answer.length) {
              app('rm -f files/relay.answer')
              res.setHeader('Cache-Control','no-store')
              res.end(answer)
              return
            }
          }
          throw Error()
        } catch {
          res.writeHead(502).end()
        } finally {
          busy = false
        }
      })
    }
  }]
})
await server.listen()
const url = 'http://127.0.0.1:5175/dlna.html?relay' + (av ? '&av' : '')
if (!process.argv.includes('--check')) {
  console.log(url + '#' + key)
} else {
  const { chromium } = await import('playwright-core')
  // Fake devices let Chromium enumerate the LAN adapter even with a VPN default route.
  const browser = await chromium.launch({channel:'chrome', args:[
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--disable-features=WebRtcHideLocalIpsWithMdns',
  ]})
  try {
    const page = await browser.newPage({viewport:{width:1440,height:820}})
    let errors = 0
    page.on('pageerror', () => errors++)
    page.on('requestfailed', () => errors++)
    page.on('console', msg => { if (msg.type() === 'error') errors++ })
    await page.goto('http://127.0.0.1:5175/dlna.html')
    await page.evaluate(async () => {
      const fake = await navigator.mediaDevices.getUserMedia({audio:true})
      fake.getTracks().forEach(track => track.stop())
    })
    await page.goto(url + (process.argv.includes('--fast') ? '&verify' : '') + '#' + key)
    const report = () => page.locator('output').allTextContents().then(lines => lines.join(' '))
    if (av) {
      const {checkAv} = await import('./check-av.mjs')
      await checkAv(page, mode)
      if (errors) throw Error('Browser errors: ' + errors)
    } else {
      const limit = Date.now() + 300000
      while (true) {
        await page.waitForTimeout(1000)
        const result = await report()
        if (result.includes('播放完成') && result.includes('传输完成') && !errors) {
          console.log(result)
          break
        }
        if (Date.now() > limit || errors || /失败|error |超时|提前关闭|不一致|取消接收/.test(result)) {
          throw Error('Relay check failed (' + errors + ' browser errors): ' + result)
        }
      }
    }
    await page.getByRole('button', {name:'停止'}).click()
    await page.getByText('已停止').waitFor()
  } finally {
    await browser.close()
    await server.close()
    adb('am force-stop org.castman')
    app('rm -rf files/hls files/relay.answer files/relay.offer files/relay.tmp files/relay.mp4')
  }
}
