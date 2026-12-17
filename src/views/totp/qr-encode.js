/**
 * 本地二维码生成（2FA 分享用）。
 *
 * 使用内置的 qrcode-generator（MIT，见 src/vendor/qrcode-generator.LICENSE.txt）；
 * 不请求任何第三方服务，2FA 密钥/分享链接只在本机浏览器内编码。
 */
import qrcode from '../../vendor/qrcode-generator.mjs'

/**
 * qrcode-generator 默认按单字节（Latin-1）写入 Byte 模式；这里替换为 UTF-8 编码，
 * 避免含中文的标签/参数在扫码后乱码。
 */
function toUtf8Bytes(text) {
  const bytes = []
  for (let index = 0; index < text.length; index += 1) {
    let code = text.charCodeAt(index)
    if (code < 0x80) {
      bytes.push(code)
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code < 0xd800 || code >= 0xe000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    } else {
      index += 1
      code = 0x10000 + (((code & 0x3ff) << 10) | (text.charCodeAt(index) & 0x3ff))
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      )
    }
  }
  return bytes
}

qrcode.stringToBytes = toUtf8Bytes

/**
 * 把文本编码成二维码模块矩阵（纯函数，便于测试）。
 * 返回 `{ count, rows }`：count 为每边模块数，rows[row][col] 为 1（深色）/ 0（浅色）。
 * 内容过长等错误抛出中文 Error，调用方展示在分享弹窗里。
 */
export function buildQrMatrix(text, { errorCorrectionLevel = 'M' } = {}) {
  const value = typeof text === 'string' ? text : ''
  if (value === '') throw new Error('缺少要生成二维码的内容。')

  const qr = qrcode(0, errorCorrectionLevel)
  qr.addData(value, 'Byte')
  try {
    qr.make()
  } catch {
    throw new Error('分享内容过长，无法生成二维码；请改用复制链接分享。')
  }

  const count = qr.getModuleCount()
  const rows = []
  for (let row = 0; row < count; row += 1) {
    const cells = new Uint8Array(count)
    for (let col = 0; col < count; col += 1) {
      cells[col] = qr.isDark(row, col) ? 1 : 0
    }
    rows.push(cells)
  }
  return { count, rows }
}

/**
 * 在 canvas 上绘制二维码（白底黑码 + 4 模块静区）。
 * 采用整数倍像素放大，避免模块边缘发虚；返回 `{ count, side, scale }`。
 */
export function renderQrToCanvas(
  canvas,
  text,
  { size = 320, errorCorrectionLevel = 'M', quietZone = 4 } = {},
) {
  if (!canvas || typeof canvas.getContext !== 'function') {
    throw new Error('当前环境无法绘制二维码。')
  }
  const { count, rows } = buildQrMatrix(text, { errorCorrectionLevel })
  const total = count + quietZone * 2
  const scale = Math.max(1, Math.floor(size / total))
  const side = total * scale

  canvas.width = side
  canvas.height = side
  const context = canvas.getContext('2d')
  if (!context) throw new Error('当前环境无法绘制二维码。')

  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, side, side)
  context.fillStyle = '#000000'
  for (let row = 0; row < count; row += 1) {
    const cells = rows[row]
    for (let col = 0; col < count; col += 1) {
      if (cells[col] === 1) {
        context.fillRect((col + quietZone) * scale, (row + quietZone) * scale, scale, scale)
      }
    }
  }
  return { count, side, scale }
}
