import QRCode from 'qrcode'

export const TICKET_TEMPLATE_STORAGE_KEY = 'vertex-events-ticket-template-v2'
export const TICKET_WIDTH = 1920
export const TICKET_HEIGHT = 1080
export const MIN_PRINT_QR_MM = 20
export const MIN_QR_MODULE_MM = 0.25
export const DEFAULT_SERIAL_FONT_SIZE_RATIO = 0.035
export const DEFAULT_PRINT_SETTINGS = {
  paperSize: 'a4',
  orientation: 'portrait',
  layoutMode: 'auto',
  ticketsPerPage: 4,
  margin: 5,
  spacing: 3,
  cuttingGuides: true,
  ticketSizeMode: 'auto',
  ticketWidthMm: 90,
  customWidthMm: 210,
  customHeightMm: 297,
}

export const PAPER_SIZES = {
  a3: { label: 'A3', width: 297, height: 420 },
  a4: { label: 'A4', width: 210, height: 297 },
  a5: { label: 'A5', width: 148, height: 210 },
  a6: { label: 'A6', width: 105, height: 148 },
  letter: { label: 'US Letter', width: 215.9, height: 279.4 },
  legal: { label: 'US Legal', width: 215.9, height: 355.6 },
}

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

export function getTicketAspectRatio(template = readTicketTemplate(), resolution = template.resolution) {
  if (template.fit !== 'cover' && template.artworkWidth > 0 && template.artworkHeight > 0) {
    const width = resolution === 3840 ? 3840 : TICKET_WIDTH
    return width / Math.round(width / (template.artworkWidth / template.artworkHeight))
  }
  return TICKET_WIDTH / TICKET_HEIGHT
}

function getQrPhysicalRatio(template, aspectRatio = getTicketAspectRatio(template)) {
  const width = template.resolution === 3840 ? 3840 : TICKET_WIDTH
  const height = Math.round(width / aspectRatio)
  const ratio = clamp(template.qrHeightRatio, 0.2, 0.45, defaultTemplate.qrHeightRatio)
  return Math.round(height * ratio) / height
}

export function getRenderedTicketPosition(point, template = readTicketTemplate()) {
  const width = TICKET_WIDTH
  const height = width / getTicketAspectRatio(template)
  const mapped = mapTemplatePoint(point, template, width, height)
  return { x: mapped.x / width * 100, y: mapped.y / height * 100 }
}

export function getTemplatePositionFromRendered(point, template = readTicketTemplate()) {
  if (template.fit === 'cover' || !template.artworkWidth || !template.artworkHeight) return point
  const width = TICKET_WIDTH
  const height = width / getTicketAspectRatio(template)
  const bounds = getArtworkBounds(template)
  return {
    x: ((point.x * width / 100) / width * bounds.width + bounds.x) / TICKET_WIDTH * 100,
    y: ((point.y * height / 100) / height * bounds.height + bounds.y) / TICKET_HEIGHT * 100,
  }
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

function getArtworkBounds(template) {
  const aspect = template.artworkWidth / template.artworkHeight
  const frameAspect = TICKET_WIDTH / TICKET_HEIGHT
  if (aspect >= frameAspect) {
    const height = TICKET_WIDTH / aspect
    return { x: 0, y: (TICKET_HEIGHT - height) / 2, width: TICKET_WIDTH, height }
  }
  const width = TICKET_HEIGHT * aspect
  return { x: (TICKET_WIDTH - width) / 2, y: 0, width, height: TICKET_HEIGHT }
}

function mapTemplatePoint(point, template, width, height) {
  if (template.fit === 'cover' || !template.artworkWidth || !template.artworkHeight) {
    return { x: point.x * width / 100, y: point.y * height / 100 }
  }
  const bounds = getArtworkBounds(template)
  return {
    x: ((point.x * TICKET_WIDTH / 100 - bounds.x) / bounds.width) * width,
    y: ((point.y * TICKET_HEIGHT / 100 - bounds.y) / bounds.height) * height,
  }
}

function getQrMatrixSize(payload) {
  if (typeof payload !== 'string' || payload.length === 0) throw new Error('Ticket QR data is unavailable.')
  return QRCode.create(payload, { errorCorrectionLevel: 'H' }).modules.size
}

export function getQrPrintRequirement(ticket, ticketHeightMm, template = readTicketTemplate()) {
  const moduleCount = getQrMatrixSize(ticket.qrPayload)
  const qrWidthMm = ticketHeightMm * getQrPhysicalRatio(template)
  const modulePitchMm = qrWidthMm / (moduleCount + 8)
  const requiredQrWidthMm = Math.max(MIN_PRINT_QR_MM, (moduleCount + 8) * MIN_QR_MODULE_MM)
  return {
    moduleCount,
    qrWidthMm,
    modulePitchMm,
    requiredQrWidthMm,
    isSafe: qrWidthMm >= requiredQrWidthMm,
  }
}

export async function renderTicket(ticket, options = {}) {
  const template = readTicketTemplate()
  const width = options.resolution === 3840 || template.resolution === 3840 ? 3840 : TICKET_WIDTH
  const aspectRatio = getTicketAspectRatio(template, width)
  const height = Math.max(1, Math.round(width / aspectRatio))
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

  const serialLayout = getSerialLayout(ticket, template, TICKET_WIDTH, TICKET_HEIGHT)
  const serialPoint = mapTemplatePoint(serialLayout, template, width, height)
  const serialFontSize = height * clamp(template.serialFontSizeRatio, 0.015, 0.08, DEFAULT_SERIAL_FONT_SIZE_RATIO)
  context.fillStyle = template.serialColor
  context.font = `600 ${serialFontSize}px Arial`
  const serialTextWidth = context.measureText(serialLayout.text).width
  context.letterSpacing = '0px'
  context.textAlign = 'left'
  context.textBaseline = 'middle'
  const serialX = Math.min(Math.max(0, serialPoint.x), Math.max(0, width - serialTextWidth - width * 0.01))
  const serialY = Math.min(Math.max(serialFontSize / 2, serialPoint.y), Math.max(serialFontSize / 2, height - serialFontSize / 2))
  context.fillText(serialLayout.text, serialX, serialY)

  const qrHeightRatio = clamp(template.qrHeightRatio, 0.2, 0.45, defaultTemplate.qrHeightRatio)
  const qrSize = Math.max(1, Math.round(height * qrHeightRatio))
  const qrPoint = mapTemplatePoint(template.positions.qr, template, width, height)
  const qrX = Math.round(Math.max(0, Math.min(width - qrSize, qrPoint.x - qrSize / 2)))
  const qrY = Math.round(Math.max(0, Math.min(height - qrSize, qrPoint.y - qrSize / 2)))
  const qrModuleCount = getQrMatrixSize(ticket.qrPayload)
  const qrData = await QRCode.toDataURL(ticket.qrPayload, {
    width: qrSize,
    margin: 4,
    errorCorrectionLevel: 'H',
    color: { dark: '#11110f', light: '#ffffff' },
  })
  const qrImage = await loadImage(qrData, 'Generated QR code could not be loaded.')
  context.imageSmoothingEnabled = false
  context.fillStyle = '#ffffff'
  context.fillRect(qrX, qrY, qrSize, qrSize)
  context.drawImage(qrImage, qrX, qrY, qrSize, qrSize)

  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((result) => result ? resolve(result) : reject(new Error('Ticket image could not be exported.')), 'image/png')
  })
  return {
    canvas,
    blob,
    dataUrl: canvas.toDataURL('image/png'),
    width,
    height,
    aspectRatio: width / height,
    qrSizePx: qrSize,
    qrModuleCount,
  }
}

function loadImage(source, errorMessage) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error(errorMessage))
    image.src = source
  })
}

async function triggerDownload(blob, filename, beforeDownload) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  try {
    if (beforeDownload) await beforeDownload()
    link.click()
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function downloadTicket(ticket, format, beforeDownload) {
  const { blob, dataUrl, aspectRatio } = await renderTicket(ticket)
  if (!blob || blob.size === 0) throw new Error('Ticket image could not be exported.')
  let file = blob
  let filename = `${ticket.id}.png`
  if (format === 'pdf') {
    const { jsPDF } = await import('jspdf')
    const pageWidthMm = 100
    const pageHeightMm = pageWidthMm / aspectRatio
    const orientation = aspectRatio >= 1 ? 'landscape' : 'portrait'
    const pdf = new jsPDF({
      orientation,
      unit: 'mm',
      format: [pageWidthMm, pageHeightMm],
      hotfixes: ['px_scaling'],
    })
    pdf.addImage(dataUrl, 'PNG', 0, 0, pageWidthMm, pageHeightMm)
    file = pdf.output('blob')
    if (!file || file.size === 0) throw new Error('Ticket PDF could not be exported.')
    filename = `${ticket.id}.pdf`
  } else if (format !== 'png') {
    throw new Error('Choose PNG or PDF format.')
  }
  await triggerDownload(file, filename, beforeDownload ? () => beforeDownload(ticket) : undefined)
}

function getPageDimensions(settings) {
  const paper = PAPER_SIZES[settings.paperSize]
  if (paper) return { width: paper.width, height: paper.height }
  const width = Number(settings.customWidthMm)
  const height = Number(settings.customHeightMm)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 50 || height < 50 || width > 1000 || height > 1000) {
    throw new Error('Custom paper dimensions must be between 50 mm and 1000 mm.')
  }
  return { width, height }
}

function getGridForCount(count, pageWidth, pageHeight, margin, spacing, aspectRatio) {
  const usableWidth = pageWidth - margin * 2
  const usableHeight = pageHeight - margin * 2
  if (usableWidth <= 0 || usableHeight <= 0) return null
  let best = null
  for (let rows = 1; rows <= count; rows += 1) {
    const columns = Math.ceil(count / rows)
    const cellWidth = (usableWidth - spacing * (columns - 1)) / columns
    const cellHeight = (usableHeight - spacing * (rows - 1)) / rows
    const ticketWidthMm = Math.min(cellWidth, cellHeight * aspectRatio)
    const ticketHeightMm = ticketWidthMm / aspectRatio
    if (ticketWidthMm <= 0 || ticketHeightMm <= 0) continue
    if (!best || ticketWidthMm > best.ticketWidthMm) {
      best = { columns, rows, capacity: columns * rows, ticketWidthMm, ticketHeightMm }
    }
  }
  return best
}

export function estimateBulkPrintLayout(settings = {}, quantity = 0, options = {}) {
  const template = options.template || readTicketTemplate()
  const aspectRatio = options.aspectRatio || getTicketAspectRatio(template)
  const page = getPageDimensions(settings)
  const orientation = settings.orientation === 'landscape' ? 'landscape' : 'portrait'
  const pageWidthMm = orientation === 'landscape' ? Math.max(page.width, page.height) : Math.min(page.width, page.height)
  const pageHeightMm = orientation === 'landscape' ? Math.min(page.width, page.height) : Math.max(page.width, page.height)
  const margin = clamp(settings.margin, 0, Math.min(pageWidthMm, pageHeightMm) / 2, DEFAULT_PRINT_SETTINGS.margin)
  const spacing = clamp(settings.spacing, 0, 100, DEFAULT_PRINT_SETTINGS.spacing)
  const layoutMode = settings.layoutMode === 'manual' ? 'manual' : 'auto'
  const manualCount = Math.round(clamp(settings.ticketsPerPage, 1, 100, DEFAULT_PRINT_SETTINGS.ticketsPerPage))
  const customTicketWidth = settings.ticketSizeMode === 'custom'
    ? Number(settings.ticketWidthMm)
    : null
  if (customTicketWidth != null && (!Number.isFinite(customTicketWidth) || customTicketWidth < 10 || customTicketWidth > 1000)) {
    throw new Error('Custom ticket width must be between 10 mm and 1000 mm.')
  }
  const moduleCount = Math.max(21, Number(options.moduleCount) || 57)
  const requiredQrWidthMm = Math.max(MIN_PRINT_QR_MM, (moduleCount + 8) * MIN_QR_MODULE_MM)
  const qrRatio = getQrPhysicalRatio(template, aspectRatio)
  let chosen = null
  let ticketsPerPage = 0
  const firstCount = layoutMode === 'manual' ? manualCount : 1
  const lastCount = layoutMode === 'manual' ? manualCount : 500

  for (let count = firstCount; count <= lastCount; count += 1) {
    const grid = getGridForCount(count, pageWidthMm, pageHeightMm, margin, spacing, aspectRatio)
    if (!grid) break
    const ticketWidthMm = customTicketWidth == null ? grid.ticketWidthMm : customTicketWidth
    const ticketHeightMm = ticketWidthMm / aspectRatio
    const fits = ticketWidthMm <= grid.ticketWidthMm + 0.001
    const qrWidthMm = ticketHeightMm * qrRatio
    const modulePitchMm = qrWidthMm / (moduleCount + 8)
    const isSafe = fits && qrWidthMm >= requiredQrWidthMm && modulePitchMm >= MIN_QR_MODULE_MM
    if (!isSafe) {
      if (layoutMode === 'manual' || !chosen) {
        chosen = { ...grid, ticketWidthMm, ticketHeightMm, qrWidthMm, modulePitchMm, requiredQrWidthMm, isSafe: false }
        ticketsPerPage = count
      }
      break
    }
    chosen = { ...grid, ticketWidthMm, ticketHeightMm, qrWidthMm, modulePitchMm, requiredQrWidthMm, isSafe: true }
    ticketsPerPage = count
  }

  if (!chosen) {
    chosen = {
      columns: 1,
      rows: 1,
      capacity: 1,
      ticketWidthMm: 0,
      ticketHeightMm: 0,
      qrWidthMm: 0,
      modulePitchMm: 0,
      requiredQrWidthMm,
      isSafe: false,
    }
  }
  return {
    ...chosen,
    pageWidthMm,
    pageHeightMm,
    margin,
    spacing,
    ticketsPerPage,
    pages: quantity > 0 && ticketsPerPage > 0 ? Math.ceil(quantity / ticketsPerPage) : 0,
    aspectRatio,
    moduleCount,
    isSafe: Boolean(chosen.isSafe),
  }
}

export async function downloadBulkPrintPdf(tickets, settings = {}) {
  if (!tickets.length) throw new Error('Select at least one ticket.')
  const template = readTicketTemplate()
  let maximumModuleCount = 21
  for (const ticket of tickets) maximumModuleCount = Math.max(maximumModuleCount, getQrMatrixSize(ticket.qrPayload))
  const layout = estimateBulkPrintLayout(settings, tickets.length, { template, moduleCount: maximumModuleCount })
  if (!layout.isSafe) {
    throw new Error(`This print layout cannot preserve a readable QR code. Use fewer tickets per page, larger paper, or a wider ticket; QR size must be at least ${layout.requiredQrWidthMm.toFixed(1)} mm (${MIN_QR_MODULE_MM.toFixed(2)} mm per module).`)
  }
  const { jsPDF } = await import('jspdf')
  const orientation = settings.orientation === 'landscape' ? 'landscape' : 'portrait'
  const pageFormat = [layout.pageWidthMm, layout.pageHeightMm]
  const pdf = new jsPDF({ orientation, unit: 'mm', format: pageFormat, compress: true })
  const pages = Math.ceil(tickets.length / layout.ticketsPerPage)

  for (let pageIndex = 0; pageIndex < pages; pageIndex += 1) {
    if (pageIndex > 0) pdf.addPage(pageFormat, orientation)
    const pageTickets = tickets.slice(pageIndex * layout.ticketsPerPage, (pageIndex + 1) * layout.ticketsPerPage)
    for (let index = 0; index < pageTickets.length; index += 1) {
      const { dataUrl } = await renderTicket(pageTickets[index])
      const column = index % layout.columns
      const row = Math.floor(index / layout.columns)
      const cellWidth = (layout.pageWidthMm - layout.margin * 2 - layout.spacing * (layout.columns - 1)) / layout.columns
      const cellHeight = (layout.pageHeightMm - layout.margin * 2 - layout.spacing * (layout.rows - 1)) / layout.rows
      const x = layout.margin + column * (cellWidth + layout.spacing) + (cellWidth - layout.ticketWidthMm) / 2
      const y = layout.margin + row * (cellHeight + layout.spacing) + (cellHeight - layout.ticketHeightMm) / 2
      pdf.addImage(dataUrl, 'PNG', x, y, layout.ticketWidthMm, layout.ticketHeightMm, undefined, 'FAST')
      if (settings.cuttingGuides) {
        pdf.setDrawColor(160)
        pdf.setLineWidth(0.15)
        const guide = 2
        pdf.line(x - guide, y, x - 0.6, y)
        pdf.line(x + layout.ticketWidthMm + 0.6, y, x + layout.ticketWidthMm + guide, y)
        pdf.line(x - guide, y + layout.ticketHeightMm, x - 0.6, y + layout.ticketHeightMm)
        pdf.line(x + layout.ticketWidthMm + 0.6, y + layout.ticketHeightMm, x + layout.ticketWidthMm + guide, y + layout.ticketHeightMm)
        pdf.line(x, y - guide, x, y - 0.6)
        pdf.line(x + layout.ticketWidthMm, y - guide, x + layout.ticketWidthMm, y - 0.6)
        pdf.line(x, y + layout.ticketHeightMm + 0.6, x, y + layout.ticketHeightMm + guide)
        pdf.line(x + layout.ticketWidthMm, y + layout.ticketHeightMm + 0.6, x + layout.ticketWidthMm, y + layout.ticketHeightMm + guide)
      }
      settings.onProgress?.({
        stage: 'rendering',
        completed: pageIndex * layout.ticketsPerPage + index + 1,
        total: tickets.length,
      })
    }
  }
  const blob = pdf.output('blob')
  if (!blob || blob.size === 0) throw new Error('Print PDF could not be exported.')
  await triggerDownload(
    blob,
    settings.filename || 'vertex-events-tickets.pdf',
    settings.onBeforeDownload ? () => settings.onBeforeDownload(tickets) : undefined,
  )
  return layout
}
