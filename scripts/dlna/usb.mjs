import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {randomUUID} from 'node:crypto'
import {createServer} from 'vite'

const key = randomUUID()
let pending
const server = await createServer({
  root: 'web',
  server: {host: '127.0.0.1', port: 5174, strictPort: true, cors: false},
  plugins: [{
    name: 'usb-probe',
    configureServer(dev) {
      dev.middlewares.use('/usb-uri', (req, res) => {
        if (req.headers.authorization !== key || req.headers.host !== '127.0.0.1:5174') {
          res.writeHead(403).end()
          return
        }
        res.setHeader('Cache-Control', 'no-store')
        res.end(pending ?? '')
        pending = undefined
      })
    }
  }]
})
await server.listen()
const adb = spawn('adb', ['exec-out','CLASSPATH=/data/local/tmp/castman-probe.jar','app_process','/','Probe'])
createInterface({input:adb.stdout}).on('line', line => {
  if (line === 'ready') console.log('http://127.0.0.1:5174/dlna.html#' + key)
  else if (/^https?:\/\//.test(line)) {
    pending = line
    console.log('URI received')
  } else console.error('Probe startup or runtime error. Check Wi-Fi and SDK versions.')
})
adb.on('exit', () => server.close())
