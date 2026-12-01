import QRCode from 'qrcode'

export const TICKET_TEMPLATE_STORAGE_KEY = 'vertex-events-ticket-template-v2'
export const TICKET_WIDTH = 1920
export const TICKET_HEIGHT = 1080
export const MIN_PRINT_QR_MM = 20
export const DEFAULT_SERIAL_FONT_SIZE_RATIO = 0.035

const defaultTemplate = {
  positions: {
    qr: { x: 78, y: 58 },
    serial: { x: 8, y: 56 },
  },
  fit: 'contain',
  resolution: TICKET_WIDTH,
  qrHeightRatio: 0.42,
  serialFontSizeRatio: DEFAULT_SERIAL_FONT_SIZE_RATIO,
  serialColor: '#f7f2e7',
  artworkDataUrl: null,
  artworkWidth: null,
  artworkHeight: null,
}

let activeTicketTemplate = null

function clamp(value, minimum, maximum, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback
}

function validHexColor(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
}

function normalizeTemplate(template) {
  const qrHeightRatio = clamp(template.qrHeightRatio, 0.2, 0.45, defaultTemplate.qrHeightRatio)
  const qrXPadding = qrHeightRatio * 28.125
  const qrYPadding = qrHeightRatio * 50
  return {
    ...defaultTemplate,
    ...template,
    fit: template.fit === 'cover' ? 'cover' : 'contain',
    resolution: template.resolution === 3840 ? 3840 : TICKET_WIDTH,
    qrHeightRatio,
    serialFontSizeRatio: clamp(template.serialFontSizeRatio, 0.015, 0.08, DEFAULT_SERIAL_FONT_SIZE_RATIO),
    serialColor: validHexColor(template.serialColor) ? template.serialColor.toLowerCase() : defaultTemplate.serialColor,
    positions: {
      qr: {
        x: clamp(template.positions?.qr?.x, qrXPadding, 100 - qrXPadding, defaultTemplate.positions.qr.x),
        y: clamp(template.positions?.qr?.y, qrYPadding, 100 - qrYPadding, defaultTemplate.positions.qr.y),
      },
      serial: {
        x: clamp(template.positions?.serial?.x, 0, 100, defaultTemplate.positions.serial.x),
        y: clamp(template.positions?.serial?.y, 0, 100, defaultTemplate.positions.serial.y),
      },
    },
  }
}

export function readTicketTemplate() {
  if (activeTicketTemplate) return activeTicketTemplate
  try {
    const stored = JSON.parse(localStorage.getItem(TICKET_TEMPLATE_STORAGE_KEY) || 'null')
    if (!stored || typeof stored !== 'object') return defaultTemplate
    return normalizeTemplate(stored)
  } catch (error) {
    throw new Error(`The saved ticket template could not be read: ${error.message}`, { cause: error })
  }
}

export function setTicketTemplateCache(template) {
  activeTicketTemplate = normalizeTemplate(template)
}

export function saveTicketTemplate(template) {
  const normalized = normalizeTemplate(template)
  setTicketTemplateCache(normalized)
  const persisted = { ...normalized }
  if (persisted.artworkDataUrl?.startsWith('blob:')) delete persisted.artworkDataUrl
  localStorage.setItem(TICKET_TEMPLATE_STORAGE_KEY, JSON.stringify(persisted))
}

export function getSerialLayout(ticket, template = readTicketTemplate(), width = TICKET_WIDTH, height = TICKET_HEIGHT) {
  const text = `SL. NO. ${String(ticket.serialNumber ?? 0).padStart(4, '0')}`
  const fontSize = height * clamp(template.serialFontSizeRatio, 0.015, 0.08, DEFAULT_SERIAL_FONT_SIZE_RATIO)
  const measureContext = document.createElement('canvas').getContext('2d')
  if (!measureContext) throw new Error('This browser could not measure ticket text.')
  measureContext.font = `600 ${fontSize}px Arial`
  measureContext.letterSpacing = '0px'
  const textWidth = measureContext.measureText(text).width
  const horizontalMargin = width * 0.01
  const verticalMargin = Math.max(height * 0.01, fontSize * 0.6)
  const maxX = Math.max(0, ((width - textWidth - horizontalMargin) / width) * 100)
  const minY = (verticalMargin / height) * 100
  const maxY = 100 - minY
  return {
    text,
    fontSize,
    x: clamp(template.positions.serial?.x, 0, maxX, defaultTemplate.positions.serial.x),
    y: clamp(template.positions.serial?.y, minY, maxY, defaultTemplate.positions.serial.y),
    maxX,
    minY,
    maxY,
  }
}

export async function renderTicket(ticket, options = {}) {
  const template = readTicketTemplate()
  const width = options.resolution === 3840 || template.resolution === 3840 ? 3840 : TICKET_WIDTH
  const height = width * 9 / 16
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('This browser could not create a ticket image.')

  context.fillStyle = '#11110f'
  context.fillRect(0, 0, width, height)
  if (template.artworkDataUrl) {
    const artwork = await loadImage(template.artworkDataUrl, 'Uploaded ticket artwork could not be loaded.')
    const scale = template.fit === 'cover'
      ? Math.max(width / artwork.width, height / artwork.height)
      : Math.min(width / artwork.width, height / artwork.height)
    const fittedWidth = artwork.width * scale
    const fittedHeight = artwork.height * scale
    context.drawImage(artwork, (width - fittedWidth) / 2, (height - fittedHeight) / 2, fittedWidth, fittedHeight)
  } else {
    context.fillStyle = '#c9a86a'
    context.fillRect(0, 0, width * 0.01, height)
    context.fillStyle = '#d7bd85'
    context.font = `600 ${height * 0.028}px Arial`
    context.letterSpacing = `${height * 0.004}px`
    context.fillText('V E R T E X   E V E N T S', width * 0.06, height * 0.12)
    context.fillStyle = '#faf7f0'
    context.font = `500 ${height * 0.075}px Georgia`
    context.letterSpacing = '0px'
    context.fillText(ticket.eventName, width * 0.06, height * 0.29, width * 0.52)
    context.fillStyle = '#b7b0a3'
    context.font = `${height * 0.035}px Arial`
    context.fillText(new Intl.DateTimeFormat('en', { month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(`${ticket.eventDate}T12:00:00`)), width * 0.06, height * 0.37)
    context.strokeStyle = '#39372f'
    context.setLineDash([height * 0.008, height * 0.012])
    context.beginPath()
    context.moveTo(width * 0.06, height * 0.47)
    context.lineTo(width * 0.94, height * 0.47)
    context.stroke()
    context.setLineDash([])
    context.fillStyle = '#d7bd85'
    context.font = `600 ${height * 0.025}px Arial`
    context.fillText('CHRISTMAS AFTER DARK', width * 0.06, height * 0.89)
  }

  const serialLayout = getSerialLayout(ticket, template, width, height)
  context.fillStyle = template.serialColor
  context.font = `600 ${serialLayout.fontSize}px Arial`
  context.letterSpacing = '0px'
  context.textAlign = 'left'
  context.textBaseline = 'middle'
  context.fillText(serialLayout.text, width * serialLayout.x / 100, height * serialLayout.y / 100)

  const qrHeightRatio = clamp(template.qrHeightRatio, 0.2, 0.45, defaultTemplate.qrHeightRatio)
  const qrSize = height * qrHeightRatio
  const qrCenterX = width * clamp(template.positions.qr?.x, qrHeightRatio * 28.125, 100 - qrHeightRatio * 28.125, defaultTemplate.positions.qr.x) / 100
  const qrCenterY = height * clamp(template.positions.qr?.y, qrHeightRatio * 50, 100 - qrHeightRatio * 50, defaultTemplate.positions.qr.y) / 100
  const qrX = Math.max(0, Math.min(width - qrSize, qrCenterX - qrSize / 2))
  const qrY = Math.max(0, Math.min(height - qrSize, qrCenterY - qrSize / 2))
  const qrData = await QRCode.toDataURL(ticket.qrPayload, {
    width: Math.round(qrSize),
    margin: 4,
    errorCorrectionLevel: 'H',
    color: { dark: '#11110f', light: '#ffffff' },
  })
  const qrImage = await loadImage(qrData, 'Generated QR code could not be loaded.')
  context.fillStyle = '#ffffff'
  context.fillRect(qrX, qrY, qrSize, qrSize)
  context.drawImage(qrImage, qrX, qrY, qrSize, qrSize)

  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((result) => result ? resolve(result) : reject(new Error('Ticket image could not be exported.')), 'image/png')
  })
  return { canvas, blob, dataUrl: canvas.toDataURL('image/png') }
}

function loadImage(source, errorMessage) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error(errorMessage))
    image.src = source
  })
}

export async function downloadTicket(ticket, format) {
  const { blob, dataUrl } = await renderTicket(ticket)
  if (format === 'pdf') {
    const { jsPDF } = await import('jspdf')
    const pdf = new jsPDF({ orientation: 'landscape', unit: 'px', format: [TICKET_WIDTH, TICKET_HEIGHT], hotfixes: ['px_scaling'] })
    pdf.addImage(dataUrl, 'PNG', 0, 0, TICKET_WIDTH, TICKET_HEIGHT)
    pdf.save(`${ticket.id}.pdf`)
    return
  }

  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `${ticket.id}.png`
  link.click()
  URL.revokeObjectURL(url)
}

function printGrid(ticketsPerPage, orientation) {
  if (orientation === 'landscape') {
    if (ticketsPerPage === 1) return { columns: 1, rows: 1 }
    if (ticketsPerPage === 2) return { columns: 2, rows: 1 }
    if (ticketsPerPage === 4) return { columns: 2, rows: 2 }
    if (ticketsPerPage === 6) return { columns: 3, rows: 2 }
    return { columns: 3, rows: 3 }
  }
  if (ticketsPerPage === 1) return { columns: 1, rows: 1 }
  if (ticketsPerPage === 2) return { columns: 1, rows: 2 }
  if (ticketsPerPage === 4) return { columns: 2, rows: 2 }
  if (ticketsPerPage === 6) return { columns: 2, rows: 3 }
  return { columns: 2, rows: 4 }
}

export function estimateBulkPrintLayout(orientation, ticketsPerPage, margin = 10, spacing = 4, quantity = ticketsPerPage) {
  const { columns, rows } = printGrid(ticketsPerPage, orientation)
  const pageWidth = orientation === 'landscape' ? 297 : 210
  const pageHeight = orientation === 'landscape' ? 210 : 297
  const cellWidth = (pageWidth - margin * 2 - spacing * (columns - 1)) / columns
  const cellHeight = (pageHeight - margin * 2 - spacing * (rows - 1)) / rows
  const ticketWidth = Math.min(cellWidth, cellHeight * 16 / 9)
  const ticketHeight = ticketWidth * 9 / 16
  const template = readTicketTemplate()
  return {
    columns,
    rows,
    pages: Math.ceil(quantity / ticketsPerPage),
    ticketWidthMm: ticketWidth,
    ticketHeightMm: ticketHeight,
    qrWidthMm: ticketHeight * (template.qrHeightRatio || defaultTemplate.qrHeightRatio),
  }
}

export async function downloadBulkPrintPdf(tickets, settings = {}) {
  if (!tickets.length) throw new Error('Select at least one ticket.')
  const { jsPDF } = await import('jspdf')
  const orientation = settings.orientation === 'landscape' ? 'landscape' : 'portrait'
  const ticketsPerPage = [1, 2, 4, 6, 8].includes(settings.ticketsPerPage) ? settings.ticketsPerPage : 4
  const margin = Math.max(5, Math.min(20, Number(settings.margin) || 10))
  const spacing = Math.max(2, Math.min(20, Number(settings.spacing) || 4))
  const estimate = estimateBulkPrintLayout(orientation, ticketsPerPage, margin, spacing, tickets.length)
  if (estimate.qrWidthMm < MIN_PRINT_QR_MM) {
    throw new Error(`This layout prints the QR at ${estimate.qrWidthMm.toFixed(1)} mm. Choose a larger ticket layout; at least ${MIN_PRINT_QR_MM} mm is required.`)
  }
  const pdf = new jsPDF({ orientation, unit: 'mm', format: 'a4', compress: true })
  const pageWidth = pdf.internal.pageSize.getWidth()
  const pageHeight = pdf.internal.pageSize.getHeight()
  const { columns, rows } = printGrid(ticketsPerPage, orientation)
  const cellWidth = (pageWidth - margin * 2 - spacing * (columns - 1)) / columns
  const cellHeight = (pageHeight - margin * 2 - spacing * (rows - 1)) / rows

  for (let offset = 0; offset < tickets.length; offset += ticketsPerPage) {
    if (offset > 0) pdf.addPage('a4', orientation)
    const pageTickets = tickets.slice(offset, offset + ticketsPerPage)
    for (let index = 0; index < pageTickets.length; index += 1) {
      const { dataUrl } = await renderTicket(pageTickets[index])
      const column = index % columns
      const row = Math.floor(index / columns)
      const aspectWidth = Math.min(cellWidth, cellHeight * 16 / 9)
      const aspectHeight = aspectWidth * 9 / 16
      const x = margin + column * (cellWidth + spacing) + (cellWidth - aspectWidth) / 2
      const y = margin + row * (cellHeight + spacing) + (cellHeight - aspectHeight) / 2
      pdf.addImage(dataUrl, 'PNG', x, y, aspectWidth, aspectHeight, undefined, 'FAST')
      if (settings.cuttingGuides) {
        pdf.setDrawColor(180)
        pdf.setLineDash([1, 1], 0)
        pdf.rect(x, y, aspectWidth, aspectHeight)
      }
    }
  }
  pdf.save(settings.filename || 'Christmas_After_Dark_Physical_Passes.pdf')
}
