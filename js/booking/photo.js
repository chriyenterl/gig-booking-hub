// Shrinks a photo in the browser before it's uploaded (up to 1600 px on the long side, JPEG),
// so a 5 MB phone picture becomes about 200 KB and the booking page stays quick.
const LONG = 1600, QUALITY = 0.82;

async function decode(blob) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch { /* try the <img> way */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } finally { URL.revokeObjectURL(url); }
}

const sizeOf = (src) => [src.naturalWidth || src.width, src.naturalHeight || src.height];

// Scales down in halves for a sharp result (one big jump looks jagged in some browsers), then saves a JPEG.
function shrink(src, w, h) {
  let [cw, ch] = sizeOf(src);
  let cur = src;
  while (cw / 2 >= w * 1.2 && ch / 2 >= h * 1.2) {
    cw = Math.round(cw / 2); ch = Math.round(ch / 2);
    const c = Object.assign(document.createElement('canvas'), { width: cw, height: ch });
    const x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.drawImage(cur, 0, 0, cw, ch);
    cur = c;
  }
  const out = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const x = out.getContext('2d');
  x.fillStyle = '#fff'; // transparent PNGs get a white background in the JPEG
  x.fillRect(0, 0, w, h);
  x.imageSmoothingQuality = 'high';
  x.drawImage(cur, 0, 0, w, h);
  return new Promise((resolve, reject) => out.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not shrink this photo.'))), 'image/jpeg', QUALITY));
}

// File → a smaller JPEG File, ready to upload.
export async function shrinkPhoto(file) {
  const img = await decode(file);
  const [w, h] = sizeOf(img);
  if (!w || !h) throw new Error('Could not read this photo.');
  const s = Math.min(1, LONG / Math.max(w, h));
  const blob = await shrink(img, Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)));
  img.close?.();
  return new File([blob], (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
}
