// Estimation prudente de la solidité d'une phrase secrète (niveau 0 = refusée, 1 = correcte, 2 = bonne, 3 = très bonne).
const COMMON = ['password', 'motdepasse', 'azerty', 'qwerty', '123456', '000000', 'letmein', 'iloveyou', 'circletalk', 'phrasesecrete', 'azertyuiop', 'abcdef']

export function passStrength(p) {
  const s = String(p || '')
  const low = s.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (s.length < 10) return { level: 0, label: 'Trop courte', bits: 0 }
  let bits
  const words = [...new Set(s.toLowerCase().split(/[\s\-_.,;:'’]+/).filter((w) => w.length >= 3))]
  if (words.length >= 3) {
    bits = words.length * 11 // une vraie phrase de mots distincts
  } else {
    const set = (/[a-z]/.test(s) ? 26 : 0) + (/[A-Z]/.test(s) ? 26 : 0) + (/\d/.test(s) ? 10 : 0) + (/[^A-Za-z0-9]/.test(s) ? 32 : 0)
    bits = Math.log2(Math.max(set, 2)) * new Set(s).size * 0.6
  }
  if (COMMON.some((c) => low.includes(c))) bits = Math.min(bits, 20)
  if (new Set(s).size <= 4) bits = Math.min(bits, 20)
  if (/(0123|1234|2345|3456|4567|5678|6789|abcd|bcde|cdef|qwer|azer)/i.test(s)) bits = Math.min(bits, 28)
  if (bits < 40) return { level: 0, label: 'Faible', bits }
  if (bits < 55) return { level: 1, label: 'Correcte', bits }
  if (bits < 70) return { level: 2, label: 'Bonne', bits }
  return { level: 3, label: 'Très bonne', bits }
}
