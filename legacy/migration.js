// Only on a fresh visit. Do not navigate or discard an existing pairing.
(() => {
  const dialog = document.createElement("dialog");
  if (!dialog.showModal) return;
  dialog.style.cssText = "background:#07151c;color:#edf9f8;border:0;border-radius:18px;width:min(540px,92vw);margin:auto;padding:34px;font:16px/1.65 sans-serif;max-height:92vh;overflow:auto";
  dialog.innerHTML = `<style>
    #move::backdrop{background:#07151ce8}
    #move a,#move button{display:inline-block;padding:12px 18px;border-radius:12px;font:600 16px sans-serif;text-decoration:none;cursor:pointer}
    #move p{color:#a4bdc3;margin:18px 0;line-height:1.9}
    #move h2{font-size:29px;margin:20px 0}
    #move button{background:none;color:#edf9f8;border:1px solid #47616c;margin-top:8px}
    </style>
    <strong style="font:bold 28px Arial"><img src="/favicon.svg" style="width:38px;vertical-align:middle" alt=""> castman</strong>
    <h2>投屏网址换新了</h2>
    <p>请在停车后打开新网址并更新车机书签。手机端请从 www.castman.org 安装 castman。</p>
    <div style="font:bold clamp(19px,4vw,28px) monospace;text-align:center;background:#11252e;color:#77e2d0;border-radius:18px;padding:20px">go.castman.org</div>
    <p>原有数据和偏好不会迁移。新版需重新授权、激活并扫码配对。</p>
    <a style="background:#77e2d0;color:#09362f;margin-right:10px" href="https://go.castman.org/">前往新版投屏 ↗</a>
    <button type="button">稍后迁移</button>`;
  dialog.id = "move";
  dialog.querySelector("button").onclick = () => dialog.close();
  document.body.append(dialog);
  dialog.showModal();
})();
