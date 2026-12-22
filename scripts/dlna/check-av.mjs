import assert from 'node:assert/strict'

export async function checkAv(page, mode) {
  const button = name => page.getByRole('button', {name,exact:true})
  const metrics = () => page.locator('#stats').evaluate(s => JSON.parse(s.dataset.metrics))
  async function wait(id, position) {
    await page.waitForFunction(([id, position]) => {
      const state = document.querySelector("#status").textContent
      if (/失败|关闭|error |中止/.test(state)) throw Error(state)
      const data = document.querySelector('#stats').dataset.metrics
      const m = data && JSON.parse(data)
      return m && m.id === id && m.pos >= position && m.drawn && m.peak > 0
    }, [id, position], {timeout:45000})
    const m = await metrics()
    console.log(m)
    return m
  }
  try {
    if (process.env.RELAY_NARROW) await page.setViewportSize({width:390,height:844})
    await button('播放').click({timeout:40000})
    const first = await wait(1, 3)
    await button('暂停').click()
    await page.waitForTimeout(150)
    const paused = await metrics()
    const clock = () => page.locator('#stats').getAttribute('data-clock')
    const frozen = await clock()
    assert.ok(frozen)
    await page.waitForTimeout(550)
    assert.equal(await clock(), frozen)
    assert.equal((await metrics()).pos, paused.pos)
    await button('继续').click()
    await wait(1, paused.pos + .6)
    async function seek(id, pos) {
      await page.getByRole('slider', {name:'播放进度'}).evaluate((s,v) => {
        s.value = String(v)
        s.dispatchEvent(new Event('change'))
      }, pos)
      const m = await wait(id,pos+1.5)
      assert.ok(Math.abs(m.last-m.pos) < .15)
      return m
    }
    const forward = await seek(2, Math.floor(first.duration*.7))
    assert.ok(forward.offset > 0 && forward.requests > first.requests)
    if (mode !== 'fixture') assert.equal(forward.kind,'206')
    await seek(3, 1)
    if (mode === 'fixture') {
      await button('重播').waitFor({timeout:30000})
      const final = await metrics()
      console.log('end', final)
      assert.equal(final.pos, final.duration)
      assert.ok(final.audioCount && final.peak > 0 && !final.gaps)
      await button('重播').click()
      await wait(4,1)
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (process.env.RELAY_SCREENSHOT) await page.screenshot({path:process.env.RELAY_SCREENSHOT})
  } catch (error) {
    console.error(await page.locator('output').allTextContents())
    throw error
  }
}
