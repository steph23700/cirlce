// Capture des médias : photo (recompressée, métadonnées supprimées) et message vocal (60 s max).
export const MAX_AUDIO_S = 60
export const MAX_BYTES = 1_800_000 // avant chiffrement et base64 : reste sous la limite de 3 M caractères du relais
export const OK_MIME = ['image/jpeg', 'audio/mp4', 'audio/webm', 'audio/ogg']

export const baseMime = (m) => String(m || '').split(';')[0].trim().toLowerCase()

async function toBitmap(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch {
    return await createImageBitmap(file)
  }
}

// Redessine l'image sur un canvas : retire l'EXIF (lieu, appareil) et réduit le poids (~100-400 Ko).
export async function compressImage(file) {
  let bmp
  try {
    bmp = await toBitmap(file)
  } catch {
    throw new Error('Image illisible.')
  }
  let max = 1280
  let q = 0.72
  for (let i = 0; i < 5; i++) {
    const r = Math.min(1, max / Math.max(bmp.width, bmp.height))
    const cv = document.createElement('canvas')
    cv.width = Math.max(1, Math.round(bmp.width * r))
    cv.height = Math.max(1, Math.round(bmp.height * r))
    cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height)
    const blob = await new Promise((res) => cv.toBlob(res, 'image/jpeg', q))
    if (blob && blob.size <= MAX_BYTES) {
      bmp.close?.()
      return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: 'image/jpeg' }
    }
    max = Math.round(max * 0.75)
    q = Math.max(0.5, q - 0.06)
  }
  bmp.close?.()
  throw new Error('Image trop volumineuse.')
}

function pickAudioMime() {
  for (const m of ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']) {
    if (window.MediaRecorder?.isTypeSupported?.(m)) return m
  }
  return ''
}

// Démarre l'enregistrement. onTick(secondes) ; onMax() est appelé à 60 s (l'appelant termine alors avec stop()).
export async function startRecording(onTick, onMax) {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('Enregistrement non disponible.')
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  const mime = pickAudioMime()
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined)
  const chunks = []
  const t0 = Date.now()
  rec.ondataavailable = (e) => e.data?.size && chunks.push(e.data)
  const stopped = new Promise((res) => (rec.onstop = res))
  const release = () => stream.getTracks().forEach((t) => t.stop())
  let maxed = false
  const iv = setInterval(() => {
    const s = (Date.now() - t0) / 1000
    onTick?.(Math.floor(s))
    if (s >= MAX_AUDIO_S && !maxed) {
      maxed = true
      onMax?.()
    }
  }, 250)
  rec.start()
  const halt = async () => {
    clearInterval(iv)
    if (rec.state !== 'inactive') rec.stop()
    await stopped
    release()
  }
  return {
    cancel: async () => {
      await halt()
    },
    stop: async () => {
      const dur = Math.min(MAX_AUDIO_S, Math.round((Date.now() - t0) / 1000))
      await halt()
      const type = baseMime(rec.mimeType || mime)
      const blob = new Blob(chunks, { type })
      if (blob.size > MAX_BYTES) throw new Error('Vocal trop volumineux.')
      return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: type, dur }
    },
  }
}
