'use strict';

function frames(nativeImage, file) {
  const size = 32, center = (size - 1) / 2;
  const source = nativeImage.createFromPath(file).resize({ width: size, height: size }).toBitmap();
  return Array.from({ length: 24 }, (_, i) => {
    const angle = i * Math.PI / 12, c = Math.cos(angle), s = Math.sin(angle);
    const pixels = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = Math.round(center + (x - center) * c + (y - center) * s);
        const v = Math.round(center - (x - center) * s + (y - center) * c);
        if (u < 0 || v < 0 || u >= size || v >= size) continue;
        const offset = 4 * (v * size + u);
        source.copy(pixels, 4 * (y * size + x), offset, offset + 4);
      }
    }
    const image = nativeImage.createFromBitmap(pixels, { width: size, height: size });
    if (image.isEmpty() || !pixels.some((byte, index) => index % 4 === 3 && byte)) throw new Error('图标为空');
    return image;
  });
}

function spinner(tray, icon, images) {
  let timer, index = 0, disposed = false;
  function tooltip(text) {
    try { tray.setToolTip(text); } catch { /* Tray may already be unavailable. */ }
  }
  tooltip('Robocopy Lite');

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    try { tray.setImage(icon); } catch { /* Still try to restore the tooltip. */ }
    tooltip('Robocopy Lite');
  }

  function update(tasks) {
    if (disposed) return;
    const copying = Array.from(tasks).some(({ enabled, rt }) => enabled && rt.running &&
      !rt.abort?.signal?.aborted && !rt.preview && rt.progress?.stage === 'copying');
    if (!copying) return stop();
    if (timer || !images.length) return;
    const tick = () => {
      if (disposed || !timer) return;
      try { tray.setImage(images[index++ % images.length]); }
      catch { images = []; stop(); }
    };
    tooltip('Robocopy Lite · 正在同步');
    timer = setInterval(tick, 90);
    tick();
  }

  update.dispose = () => {
    disposed = true;
    stop();
  };
  return update;
}

module.exports = { frames, spinner };
