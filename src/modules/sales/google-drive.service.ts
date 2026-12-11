import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { google, drive_v3 } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import { Readable } from 'stream';

type DriveAttachment = {
  name?: string;
  mime?: string;
  dataBase64?: string;
};

const DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive',
];

@Injectable()
export class GoogleDriveService {
  private readonly logger = new Logger(GoogleDriveService.name);
  private drive: drive_v3.Drive | null = null;
  private folderId: string | null = null;
  /** En pruebas, raíz real: carpeta `pruebas` dentro de GOOGLE_DRIVE_FOLDER_ID. */
  private documentsRootId: string | null = null;
  private oauth2: OAuth2Client | null = null;
  private authMode: 'oauth' | 'service_account' | 'none' = 'none';

  constructor(private readonly config: ConfigService) {
    this.init();
  }

  private init() {
    const folderId = this.config.get<string>('GOOGLE_DRIVE_FOLDER_ID')?.trim();
    if (!folderId) {
      this.logger.warn('GOOGLE_DRIVE_FOLDER_ID no configurado; no se subirá a Drive');
      return;
    }
    this.folderId = folderId;

    if (this.initOAuth()) return;
    this.initServiceAccount();
  }

  private initOAuth(): boolean {
    const clientId = this.config.get<string>('GOOGLE_OAUTH_CLIENT_ID')?.trim();
    const clientSecret = this.config
      .get<string>('GOOGLE_OAUTH_CLIENT_SECRET')
      ?.trim();
    const redirectUri =
      this.config.get<string>('GOOGLE_OAUTH_REDIRECT_URI')?.trim() ||
      'http://localhost:3022/api/drive/oauth/callback';
    const refreshToken = this.config
      .get<string>('GOOGLE_OAUTH_REFRESH_TOKEN')
      ?.trim();

    if (!clientId || !clientSecret) return false;

    this.oauth2 = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
    if (refreshToken) {
      this.oauth2.setCredentials({ refresh_token: refreshToken });
      this.drive = google.drive({ version: 'v3', auth: this.oauth2 });
      this.authMode = 'oauth';
      this.logger.log('Google Drive listo (OAuth usuario Workspace)');
      return true;
    }

    this.logger.warn(
      'Falta GOOGLE_OAUTH_REFRESH_TOKEN en .env. Abre /api/drive/oauth/start con el usuario Workspace.',
    );
    return true;
  }

  private initServiceAccount() {
    const keyJson = this.config.get<string>('GOOGLE_SERVICE_ACCOUNT_JSON')?.trim();

    try {
      const credentials = keyJson
        ? (JSON.parse(keyJson) as Record<string, unknown>)
        : null;

      if (!credentials) {
        this.logger.warn('Sin credenciales Drive (OAuth ni Service Account)');
        return;
      }

      const auth = new google.auth.GoogleAuth({
        credentials,
        scopes: ['https://www.googleapis.com/auth/drive'],
      });
      this.drive = google.drive({ version: 'v3', auth });
      this.authMode = 'service_account';
      this.logger.warn(
        'Google Drive con Service Account (puede fallar por cuota en Drive personal)',
      );
    } catch (e) {
      this.logger.error(
        `No se pudo inicializar Google Drive: ${(e as Error).message}`,
      );
    }
  }

  isEnabled() {
    return Boolean(this.drive && this.folderId);
  }

  getAuthMode() {
    return this.authMode;
  }

  needsOAuthConsent() {
    return Boolean(this.oauth2) && this.authMode !== 'oauth';
  }

  getAuthUrl(): string {
    if (!this.oauth2) {
      throw new Error('OAuth no configurado (faltan CLIENT_ID / SECRET)');
    }
    return this.oauth2.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: DRIVE_SCOPES,
    });
  }

  async handleOAuthCallback(code: string) {
    if (!this.oauth2) {
      throw new Error('OAuth no configurado');
    }
    const { tokens } = await this.oauth2.getToken(code);
    if (!tokens.refresh_token) {
      throw new Error(
        'Google no devolvió refresh_token. Revoca el acceso de la app en la cuenta y vuelve a autorizar.',
      );
    }
    this.oauth2.setCredentials(tokens);
    this.drive = google.drive({ version: 'v3', auth: this.oauth2 });
    this.authMode = 'oauth';
    this.logger.log(
      'OAuth Drive autorizado en memoria. Copia GOOGLE_OAUTH_REFRESH_TOKEN al .env y reinicia.',
    );
    return {
      ok: true,
      mode: this.authMode,
      folderId: this.folderId,
      refreshToken: tokens.refresh_token,
      hint: 'Pon GOOGLE_OAUTH_REFRESH_TOKEN en el .env y reinicia el backend.',
    };
  }

  private bufferFromAttachment(att: DriveAttachment): Buffer | null {
    const raw = (att.dataBase64 ?? '').trim();
    if (!raw) return null;
    const b64 = raw.includes(',') ? raw.split(',')[1]! : raw;
    try {
      return Buffer.from(b64, 'base64');
    } catch {
      return null;
    }
  }

  private sanitizeDriveName(value: string, max = 80): string {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max) || 'Sin-nombre';
  }

  private static readonly MONTH_LABELS = [
    'enero',
    'febrero',
    'marzo',
    'abril',
    'mayo',
    'junio',
    'julio',
    'agosto',
    'septiembre',
    'octubre',
    'noviembre',
    'diciembre',
  ] as const;

  /** Año/mes/día en zona de negocio. Mes: `10-octubre`. Día: `07`. */
  private resolveYearMonthDay(fecha?: string | Date | null): {
    year: string;
    month: string;
    day: string;
  } {
    const tz =
      this.config.get<string>('BUSINESS_TIMEZONE')?.trim() ||
      'America/Mexico_City';
    const fromFecha = this.calendarDate(fecha);
    const date =
      fromFecha && /^\d{4}-\d{2}-\d{2}$/.test(fromFecha)
        ? new Date(`${fromFecha}T12:00:00`)
        : new Date();
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const year = parts.find((p) => p.type === 'year')?.value ?? '0000';
    const monthNum = parts.find((p) => p.type === 'month')?.value ?? '01';
    const day = parts.find((p) => p.type === 'day')?.value ?? '01';
    const idx = Math.max(0, Math.min(11, Number(monthNum) - 1));
    const month = `${monthNum}-${GoogleDriveService.MONTH_LABELS[idx]}`;
    return { year, month, day };
  }

  /** YYYY-MM-DD. Acepta texto o Date de la columna sin correr el día. */
  private calendarDate(fecha?: string | Date | null): string {
    if (fecha instanceof Date && !Number.isNaN(fecha.getTime())) {
      const year = fecha.getUTCFullYear();
      const month = String(fecha.getUTCMonth() + 1).padStart(2, '0');
      const day = String(fecha.getUTCDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }
    return String(fecha ?? '').trim().slice(0, 10);
  }

  private async findChildFolder(
    parentId: string,
    name: string,
  ): Promise<string | null> {
    if (!this.drive) return null;
    const escaped = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const res = await this.drive.files.list({
      q: [
        `'${parentId}' in parents`,
        `name = '${escaped}'`,
        `mimeType = 'application/vnd.google-apps.folder'`,
        'trashed = false',
      ].join(' and '),
      fields: 'files(id, name)',
      pageSize: 1,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    return res.data.files?.[0]?.id ?? null;
  }

  private async findOrCreateFolder(parentId: string, name: string) {
    if (!this.drive) throw new Error('Drive no configurado');
    const existing = await this.findChildFolder(parentId, name);
    if (existing) {
      return { id: existing, name, webViewLink: null as string | null };
    }
    const res = await this.drive.files.create({
      requestBody: {
        name,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [parentId],
      },
      fields: 'id, name, webViewLink',
      supportsAllDrives: true,
    });
    return {
      id: res.data.id!,
      name: res.data.name ?? name,
      webViewLink: res.data.webViewLink ?? null,
    };
  }

  /**
   * Producción: raíz configurada.
   * Pruebas: raíz → pruebas → AÑO → MES → DÍA → FOLIO-nombrecliente
   */
  private isPruebas(): boolean {
    const env = (this.config.get<string>('NODE_ENV') ?? '').trim().toLowerCase();
    return env !== 'production';
  }

  private async documentsRoot(): Promise<string> {
    if (!this.drive || !this.folderId) {
      throw new Error('Drive no configurado');
    }
    if (!this.isPruebas()) return this.folderId;
    if (this.documentsRootId) return this.documentsRootId;
    const folder = await this.findOrCreateFolder(this.folderId, 'pruebas');
    this.documentsRootId = folder.id;
    this.logger.log('Drive: ambiente de pruebas, documentos en la carpeta pruebas');
    return folder.id;
  }

  private async createSaleFolder(params: {
    folio: number | string;
    titularName: string | null;
    fecha?: string | Date | null;
  }) {
    if (!this.drive || !this.folderId) {
      throw new Error('Drive no configurado');
    }
    const { year, month, day } = this.resolveYearMonthDay(params.fecha);
    const client = this.sanitizeDriveName(params.titularName || 'Sin titular');
    const saleFolderName = `${params.folio}-${client}`;

    const rootId = await this.documentsRoot();
    const yearFolder = await this.findOrCreateFolder(rootId, year);
    const monthFolder = await this.findOrCreateFolder(yearFolder.id, month);
    const dayFolder = await this.findOrCreateFolder(monthFolder.id, day);
    const saleFolder = await this.findOrCreateFolder(
      dayFolder.id,
      saleFolderName,
    );

    // webViewLink solo viene al crear; si reutiliza carpeta, armar URL
    const webViewLink =
      saleFolder.webViewLink ||
      `https://drive.google.com/drive/folders/${saleFolder.id}`;

    const pathPrefix = this.isPruebas() ? 'pruebas/' : '';
    return {
      id: saleFolder.id,
      name: `${pathPrefix}${year}/${month}/${day}/${saleFolderName}`,
      webViewLink,
    };
  }

  private async shareAnyoneReader(fileId: string): Promise<void> {
    if (!this.drive) return;
    try {
      await this.drive.permissions.create({
        fileId,
        requestBody: { type: 'anyone', role: 'reader' },
        supportsAllDrives: true,
      });
    } catch (e) {
      this.logger.warn(
        `Drive: no se pudo compartir ${fileId}: ${(e as Error).message}`,
      );
    }
  }

  /** URL que n8n puede descargar (requiere permiso "anyone"). */
  driveDownloadUrl(fileId: string): string {
    return `https://drive.google.com/uc?export=download&id=${fileId}`;
  }

  /**
   * Crea (o reutiliza) la carpeta de la venta y sube el ticket de pago.
   * Se usa al registrar el pago, antes de la firma.
   */
  async uploadSaleTicket(params: {
    saleId: number;
    titularName: string | null;
    fecha?: string | null;
    existingFolderId?: string | null;
    existingFolderPath?: string | null;
    existingFolderUrl?: string | null;
    fileName: string;
    mime?: string | null;
    dataBase64: string;
  }): Promise<{
    folderId: string;
    folderName: string;
    folderUrl: string | null;
    fileId: string;
    fileName: string;
    fileUrl: string | null;
    downloadUrl: string;
  } | null> {
    if (!this.isEnabled()) return null;
    const buffer = this.bufferFromAttachment({
      name: params.fileName,
      mime: params.mime || 'application/pdf',
      dataBase64: params.dataBase64,
    });
    if (!buffer) return null;

    const folder = await this.resolveSaleFolder({
      folio: String(params.saleId),
      titularName: params.titularName,
      fecha: params.fecha,
      existingFolderId: params.existingFolderId,
      existingFolderPath: params.existingFolderPath,
      existingFolderUrl: params.existingFolderUrl,
    });
    const folderId = folder.id;
    const folderName = folder.name;
    const folderUrl = folder.webViewLink;

    const name = params.fileName.endsWith('.pdf')
      ? params.fileName
      : `${params.saleId}-Ticket.pdf`;
    const uploaded = await this.uploadBuffer(
      folderId,
      name,
      params.mime || 'application/pdf',
      buffer,
    );
    await this.shareAnyoneReader(uploaded.id);
    return {
      folderId,
      folderName,
      folderUrl:
        folderUrl || `https://drive.google.com/drive/folders/${folderId}`,
      fileId: uploaded.id,
      fileName: uploaded.name,
      fileUrl: uploaded.webViewLink,
      downloadUrl: this.driveDownloadUrl(uploaded.id),
    };
  }

  private async uploadBuffer(
    parentId: string,
    fileName: string,
    mime: string,
    buffer: Buffer,
  ) {
    if (!this.drive) throw new Error('Drive no configurado');
    const res = await this.drive.files.create({
      requestBody: {
        name: fileName,
        parents: [parentId],
      },
      media: {
        mimeType: mime || 'application/octet-stream',
        body: Readable.from(buffer),
      },
      fields: 'id, name, webViewLink',
      supportsAllDrives: true,
    });
    return {
      id: res.data.id!,
      name: res.data.name ?? fileName,
      webViewLink: res.data.webViewLink ?? null,
    };
  }

  /** Carpeta de la venta. Reutiliza la ruta AÑO/MES/DÍA si ya existe. */
  async ensureSaleFolder(params: {
    folio: number | string;
    titularName: string | null;
    fecha?: string | Date | null;
  }) {
    return this.createSaleFolder(params);
  }

  /**
   * Carpeta ya guardada en el expediente, o una nueva si esa ya no existe.
   * Un cambio de titular no abre otra mientras el id siga en Drive.
   */
  async resolveSaleFolder(params: {
    folio: number | string;
    titularName: string | null;
    fecha?: string | Date | null;
    existingFolderId?: string | null;
    existingFolderPath?: string | null;
    existingFolderUrl?: string | null;
  }) {
    const existingId = (params.existingFolderId || '').trim();
    if (existingId && (await this.saleFolderStillThere(existingId))) {
      const path = (params.existingFolderPath || '').trim();
      const url = (params.existingFolderUrl || '').trim();
      return {
        id: existingId,
        name: path,
        webViewLink: url || `https://drive.google.com/drive/folders/${existingId}`,
      };
    }
    if (existingId) {
      this.logger.warn(
        `Drive: la carpeta ${existingId} ya no existe; se crea otra para el folio ${params.folio}`,
      );
    }
    return this.createSaleFolder(params);
  }

  /** El id responde y la carpeta no está en la papelera. */
  private async saleFolderStillThere(folderId: string): Promise<boolean> {
    if (!this.drive) return false;
    try {
      const res = await this.drive.files.get({
        fileId: folderId,
        fields: 'id, trashed, mimeType',
        supportsAllDrives: true,
      });
      if (res.data.trashed) return false;
      if (
        res.data.mimeType &&
        res.data.mimeType !== 'application/vnd.google-apps.folder'
      ) {
        return false;
      }
      return Boolean(res.data.id);
    } catch (error) {
      const status = Number(
        (error as { code?: number | string }).code ??
          (error as { response?: { status?: number | string } }).response
            ?.status,
      );
      if (status === 404) return false;
      this.logger.warn(
        `Drive: no se pudo comprobar la carpeta ${folderId}: ${(error as Error).message}`,
      );
      return true;
    }
  }

  async trashFile(fileId: string): Promise<void> {
    if (!this.drive || !fileId.trim()) return;
    try {
      await this.drive.files.update({
        fileId,
        requestBody: { trashed: true },
        supportsAllDrives: true,
      });
    } catch (e) {
      this.logger.warn(
        `Drive: no se pudo enviar a la papelera ${fileId}: ${(e as Error).message}`,
      );
    }
  }

  /**
   * Sustituye un archivo de la venta. Conserva el id si ya existe.
   * El nombre tiene que coincidir completo: `Comprobante` no puede
   * agarrar `ComprobanteTransferencia`.
   */
  async replaceSaleFile(params: {
    folderId: string;
    fileName: string;
    mime: string;
    buffer: Buffer;
    existingFileId?: string | null;
    legacyFileNames?: string[] | null;
    blockedFileIds?: string[] | null;
  }): Promise<{ id: string; name: string; url: string | null }> {
    const mime = params.mime || 'application/pdf';
    const blocked = new Set(
      (params.blockedFileIds ?? []).map((id) => id.trim()).filter(Boolean),
    );
    const existingId = (params.existingFileId || '').trim();
    if (existingId && !blocked.has(existingId)) {
      try {
        const updated = await this.updateFileBuffer(existingId, mime, params.buffer);
        return {
          id: updated.id,
          name: updated.name || params.fileName,
          url: updated.url,
        };
      } catch (e) {
        this.logger.warn(
          `Drive: no se pudo reemplazar ${existingId}: ${(e as Error).message}`,
        );
      }
    }
    const names = [params.fileName, ...(params.legacyFileNames ?? [])]
      .map((name) => name.trim())
      .filter(Boolean);
    const exact: { id: string; name: string; url: string | null }[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      const found = await this.findSalePdfsInFolder(params.folderId, name);
      for (const file of found) {
        if (seen.has(file.id) || blocked.has(file.id)) continue;
        if (file.name.trim().toLowerCase() !== name.toLowerCase()) continue;
        seen.add(file.id);
        exact.push(file);
      }
    }
    if (exact.length) {
      const [first, ...rest] = exact;
      const updated = await this.updateFileBuffer(first.id, mime, params.buffer);
      const sameName = first.name.trim().toLowerCase();
      for (const extra of rest) {
        if (extra.name.trim().toLowerCase() === sameName) {
          await this.trashFile(extra.id);
        }
      }
      return {
        id: updated.id,
        name: updated.name || first.name,
        url: updated.url,
      };
    }
    const created = await this.uploadBuffer(
      params.folderId,
      params.fileName,
      mime,
      params.buffer,
    );
    await this.shareAnyoneReader(created.id);
    return {
      id: created.id,
      name: created.name,
      url: created.webViewLink,
    };
  }

  /** Reemplaza el contenido de un archivo existente (mismo id / enlace). */
  async updateFileBuffer(
    fileId: string,
    mime: string,
    buffer: Buffer,
  ): Promise<{ id: string; name: string; url: string | null }> {
    if (!this.drive) throw new Error('Drive no configurado');
    const res = await this.drive.files.update({
      fileId,
      media: {
        mimeType: mime || 'application/octet-stream',
        body: Readable.from(buffer),
      },
      fields: 'id, name, webViewLink',
      supportsAllDrives: true,
    });
    return {
      id: res.data.id ?? fileId,
      name: res.data.name ?? '',
      url: res.data.webViewLink ?? null,
    };
  }

  /**
   * Sube los documentos de la firma. INE y tarjeta se guardan solo
   * como el PDF de ambos lados.
   * Si el expediente ya tiene carpeta, se usa ese id. El nombre del
   * titular no abre otra carpeta.
   * El caller (signSale) falla el flujo si esta subida no es exitosa.
   */
  async uploadSaleDocuments(params: {
    saleId: number;
    titularName: string | null;
    /** Fecha del contrato (YYYY-MM-DD); define carpeta AÑO/MES/DÍA. */
    fecha?: string | null;
    existingFolderId?: string | null;
    existingFolderPath?: string | null;
    existingFolderUrl?: string | null;
    documentos: Record<string, unknown>;
    /** Vista previa del contrato generada en el front (opcional). */
    caratulaPdf?: DriveAttachment | null;
    cartaFacturaPdf?: DriveAttachment | null;
    cartaNoFacturaPdf?: DriveAttachment | null;
    cartaExclusionesPdf?: DriveAttachment | null;
    reglamentoParquePdf?: DriveAttachment | null;
    reglamentoParqueFolletoPdf?: DriveAttachment | null;
    cartaAutorizacionPdf?: DriveAttachment | null;
    cartaNominaPdf?: DriveAttachment | null;
    solicitudReconocimientoPdfs?: DriveAttachment[] | null;
    cartaNoPapeleriaPdfs?: DriveAttachment[] | null;
    solicitudCancelacionPdfs?: DriveAttachment[] | null;
    tarjetaPdf?: DriveAttachment | null;
    inePdf?: DriveAttachment | null;
  }): Promise<{
    folderId: string;
    folderName: string;
    folderUrl: string | null;
    files: { key: string; id: string; name: string; url: string | null }[];
  } | null> {
    if (!this.isEnabled()) return null;

    const {
      saleId,
      titularName,
      fecha,
      existingFolderId,
      existingFolderPath,
      existingFolderUrl,
      documentos,
      caratulaPdf,
      cartaFacturaPdf,
      cartaNoFacturaPdf,
      cartaExclusionesPdf,
      reglamentoParquePdf,
      reglamentoParqueFolletoPdf,
      cartaAutorizacionPdf,
      cartaNominaPdf,
      solicitudReconocimientoPdfs,
      cartaNoPapeleriaPdfs,
      solicitudCancelacionPdfs,
      tarjetaPdf,
      inePdf,
    } = params;
    const folio = String(saleId);
    const folder = await this.resolveSaleFolder({
      folio,
      titularName,
      fecha,
      existingFolderId,
      existingFolderPath,
      existingFolderUrl,
    });
    const files: {
      key: string;
      id: string;
      name: string;
      url: string | null;
    }[] = [];

    const entries: { key: string; label: string }[] = [
      { key: 'comprobanteDomicilio', label: 'ComprobanteDomicilio' },
      { key: 'constanciaSituacionFiscal', label: 'ConstanciaFiscal' },
      { key: 'ticketPago', label: 'Ticket' },
      { key: 'comprobanteTransferencia', label: 'ComprobanteTransferencia' },
      { key: 'firmaCliente', label: 'Firma' },
      { key: 'reciboNomina', label: 'ReciboNomina' },
      { key: 'domiciliacionBanorte', label: 'DomiciliacionBanorte' },
    ];

    for (const { key, label } of entries) {
      const att = documentos[key] as DriveAttachment | null | undefined;
      if (!att?.dataBase64) continue;
      const buffer = this.bufferFromAttachment(att);
      if (!buffer) continue;
      const ext = att.mime?.includes('pdf')
        ? 'pdf'
        : att.mime?.includes('jpeg') || att.mime?.includes('jpg')
          ? 'jpg'
          : att.mime?.includes('png')
            ? 'png'
            : att.name?.split('.').pop() || 'bin';
      const uploaded = await this.uploadBuffer(
        folder.id,
        `${folio}-${label}.${ext}`,
        att.mime || 'application/octet-stream',
        buffer,
      );
      files.push({
        key,
        id: uploaded.id,
        name: uploaded.name,
        url: uploaded.webViewLink,
      });
    }

    if (caratulaPdf?.dataBase64) {
      const buffer = this.bufferFromAttachment(caratulaPdf);
      if (buffer) {
        const uploaded = await this.uploadBuffer(
          folder.id,
          `${folio}-Caratula.pdf`,
          caratulaPdf.mime || 'application/pdf',
          buffer,
        );
        files.push({
          key: 'caratulaPdf',
          id: uploaded.id,
          name: uploaded.name,
          url: uploaded.webViewLink,
        });
      }
    }

    if (cartaFacturaPdf?.dataBase64) {
      const buffer = this.bufferFromAttachment(cartaFacturaPdf);
      if (buffer) {
        const uploaded = await this.uploadBuffer(
          folder.id,
          `${folio}-CartaRequerimientoFactura.pdf`,
          cartaFacturaPdf.mime || 'application/pdf',
          buffer,
        );
        files.push({
          key: 'cartaFacturaPdf',
          id: uploaded.id,
          name: uploaded.name,
          url: uploaded.webViewLink,
        });
      }
    }

    if (cartaNoFacturaPdf?.dataBase64) {
      const buffer = this.bufferFromAttachment(cartaNoFacturaPdf);
      if (buffer) {
        const uploaded = await this.uploadBuffer(
          folder.id,
          `${folio}-ConsentimientoNoFactura.pdf`,
          cartaNoFacturaPdf.mime || 'application/pdf',
          buffer,
        );
        files.push({
          key: 'cartaNoFacturaPdf',
          id: uploaded.id,
          name: uploaded.name,
          url: uploaded.webViewLink,
        });
      }
    }

    if (cartaExclusionesPdf?.dataBase64) {
      const buffer = this.bufferFromAttachment(cartaExclusionesPdf);
      if (buffer) {
        const uploaded = await this.uploadBuffer(
          folder.id,
          `${folio}-CartaAceptacionExclusiones.pdf`,
          cartaExclusionesPdf.mime || 'application/pdf',
          buffer,
        );
        files.push({
          key: 'cartaExclusionesPdf',
          id: uploaded.id,
          name: uploaded.name,
          url: uploaded.webViewLink,
        });
      }
    }

    if (reglamentoParquePdf?.dataBase64) {
      const buffer = this.bufferFromAttachment(reglamentoParquePdf);
      if (buffer) {
        const uploaded = await this.uploadBuffer(
          folder.id,
          `${folio}-ReglamentoParque.pdf`,
          reglamentoParquePdf.mime || 'application/pdf',
          buffer,
        );
        files.push({
          key: 'reglamentoParquePdf',
          id: uploaded.id,
          name: uploaded.name,
          url: uploaded.webViewLink,
        });
      }
    }

    if (reglamentoParqueFolletoPdf?.dataBase64) {
      const buffer = this.bufferFromAttachment(reglamentoParqueFolletoPdf);
      if (buffer) {
        const uploaded = await this.uploadBuffer(
          folder.id,
          `${folio}-ReglamentoParqueFolleto.pdf`,
          reglamentoParqueFolletoPdf.mime || 'application/pdf',
          buffer,
        );
        files.push({
          key: 'reglamentoParqueFolletoPdf',
          id: uploaded.id,
          name: uploaded.name,
          url: uploaded.webViewLink,
        });
      }
    }

    if (cartaAutorizacionPdf?.dataBase64) {
      const buffer = this.bufferFromAttachment(cartaAutorizacionPdf);
      if (buffer) {
        const uploaded = await this.uploadBuffer(
          folder.id,
          `${folio}-CartaAutorizacionCargoAutomatico.pdf`,
          cartaAutorizacionPdf.mime || 'application/pdf',
          buffer,
        );
        files.push({
          key: 'cartaAutorizacionPdf',
          id: uploaded.id,
          name: uploaded.name,
          url: uploaded.webViewLink,
        });
      }
    }

    if (cartaNominaPdf?.dataBase64) {
      const buffer = this.bufferFromAttachment(cartaNominaPdf);
      if (buffer) {
        const uploaded = await this.uploadBuffer(
          folder.id,
          `${folio}-CartaConsentimientoNomina.pdf`,
          cartaNominaPdf.mime || 'application/pdf',
          buffer,
        );
        files.push({
          key: 'cartaNominaPdf',
          id: uploaded.id,
          name: uploaded.name,
          url: uploaded.webViewLink,
        });
      }
    }

    for (const [index, pdf] of (solicitudReconocimientoPdfs ?? []).entries()) {
      if (!pdf?.dataBase64) continue;
      const buffer = this.bufferFromAttachment(pdf);
      if (!buffer) continue;
      const safeName = (pdf.name || `solicitud-${index + 1}.pdf`).replace(
        /[^\w.-]+/g,
        '-',
      );
      const filename = safeName.startsWith(`${folio}-`)
        ? safeName
        : `${folio}-SolicitudReconocimientoSaldo-${safeName}`;
      const uploaded = await this.uploadBuffer(
        folder.id,
        filename,
        pdf.mime || 'application/pdf',
        buffer,
      );
      files.push({
        key: `solicitudReconocimientoPdf:${index}`,
        id: uploaded.id,
        name: uploaded.name,
        url: uploaded.webViewLink,
      });
    }

    for (const [index, pdf] of (cartaNoPapeleriaPdfs ?? []).entries()) {
      if (!pdf?.dataBase64) continue;
      const buffer = this.bufferFromAttachment(pdf);
      if (!buffer) continue;
      const safeName = (pdf.name || `no-papeleria-${index + 1}.pdf`).replace(
        /[^\w.-]+/g,
        '-',
      );
      const filename = safeName.startsWith(`${folio}-`)
        ? safeName
        : `${folio}-CartaNoPapeleria-${safeName}`;
      const uploaded = await this.uploadBuffer(
        folder.id,
        filename,
        pdf.mime || 'application/pdf',
        buffer,
      );
      files.push({
        key: `cartaNoPapeleriaPdf:${index}`,
        id: uploaded.id,
        name: uploaded.name,
        url: uploaded.webViewLink,
      });
    }

    for (const [index, pdf] of (solicitudCancelacionPdfs ?? []).entries()) {
      if (!pdf?.dataBase64) continue;
      const buffer = this.bufferFromAttachment(pdf);
      if (!buffer) continue;
      const safeName = (pdf.name || `cancelacion-${index + 1}.pdf`).replace(
        /[^\w.-]+/g,
        '-',
      );
      const filename = safeName.startsWith(`${folio}-`)
        ? safeName
        : `${folio}-SolicitudCancelacionContrato-${safeName}`;
      const uploaded = await this.uploadBuffer(
        folder.id,
        filename,
        pdf.mime || 'application/pdf',
        buffer,
      );
      files.push({
        key: `solicitudCancelacionPdf:${index}`,
        id: uploaded.id,
        name: uploaded.name,
        url: uploaded.webViewLink,
      });
    }

    if (tarjetaPdf?.dataBase64) {
      const buffer = this.bufferFromAttachment(tarjetaPdf);
      if (buffer) {
        const uploaded = await this.uploadBuffer(
          folder.id,
          `${folio}-TarjetaAmbosLados.pdf`,
          tarjetaPdf.mime || 'application/pdf',
          buffer,
        );
        files.push({
          key: 'tarjetaPdf',
          id: uploaded.id,
          name: uploaded.name,
          url: uploaded.webViewLink,
        });
      }
    }

    if (inePdf?.dataBase64) {
      const buffer = this.bufferFromAttachment(inePdf);
      if (buffer) {
        const uploaded = await this.uploadBuffer(
          folder.id,
          `${folio}-INE-AmbosLados.pdf`,
          inePdf.mime || 'application/pdf',
          buffer,
        );
        files.push({
          key: 'inePdf',
          id: uploaded.id,
          name: uploaded.name,
          url: uploaded.webViewLink,
        });
      }
    }

    this.logger.log(
      `Drive: venta #${saleId} → ${folder.name} (${files.length} archivos) [${this.authMode}]`,
    );

    return {
      folderId: folder.id,
      folderName: folder.name,
      folderUrl:
        folder.webViewLink ||
        `https://drive.google.com/drive/folders/${folder.id}`,
      files,
    };
  }

  /** Prueba de subida (md/pdf) a la carpeta raíz configurada. */
  async uploadTestFile(fileName: string, mime: string, buffer: Buffer) {
    if (!this.isEnabled() || !this.folderId) {
      throw new Error('Drive no habilitado o sin token OAuth');
    }
    const rootId = await this.documentsRoot();
    return this.uploadBuffer(rootId, fileName, mime, buffer);
  }

  /** Busca un PDF de la venta en su carpeta de Drive. */
  async findSalePdfsInFolder(
    folderId: string,
    nameContains: string,
  ): Promise<{ id: string; name: string; url: string | null }[]> {
    if (!this.drive || !folderId?.trim() || !nameContains.trim()) return [];
    try {
      const res = await this.drive.files.list({
        q: [
          `'${folderId}' in parents`,
          `name contains '${nameContains.replace(/'/g, "\\'")}'`,
          'trashed = false',
        ].join(' and '),
        fields: 'files(id, name, webViewLink)',
        pageSize: 20,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });
      return (res.data.files ?? [])
        .filter((file) => file.id)
        .map((file) => ({
          id: file.id as string,
          name: file.name ?? nameContains,
          url: file.webViewLink ?? null,
        }));
    } catch (e) {
      this.logger.warn(
        `Drive list ${nameContains}: ${(e as Error).message}`,
      );
      return [];
    }
  }

  async findSalePdfInFolder(
    folderId: string,
    nameContains: string,
  ): Promise<{ id: string; name: string; url: string | null } | null> {
    if (!this.drive || !folderId?.trim() || !nameContains.trim()) return null;
    try {
      const res = await this.drive.files.list({
        q: [
          `'${folderId}' in parents`,
          `name contains '${nameContains.replace(/'/g, "\\'")}'`,
          'trashed = false',
        ].join(' and '),
        fields: 'files(id, name, webViewLink)',
        pageSize: 1,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });
      const file = res.data.files?.[0];
      if (!file?.id) return null;
      return {
        id: file.id,
        name: file.name ?? nameContains,
        url: file.webViewLink ?? null,
      };
    } catch (e) {
      this.logger.warn(
        `Drive: no se pudo buscar ${nameContains}: ${(e as Error).message}`,
      );
      return null;
    }
  }

  /** Busca la carátula ya subida en la carpeta de la venta (ventas firmadas antes del fix). */
  async findCaratulaInFolder(
    folderId: string,
    saleId: number,
  ): Promise<{ id: string; name: string; url: string | null } | null> {
    return this.findSalePdfInFolder(folderId, `${saleId}-Caratula`);
  }

  /** Descarga un archivo de Drive como base64 (p. ej. firma para vista previa). */
  async downloadFileBase64(
    fileId: string,
  ): Promise<{ mime: string; dataBase64: string } | null> {
    if (!this.drive || !fileId?.trim()) return null;
    try {
      const meta = await this.drive.files.get({
        fileId,
        fields: 'id, mimeType',
        supportsAllDrives: true,
      });
      const res = await this.drive.files.get(
        {
          fileId,
          alt: 'media',
          supportsAllDrives: true,
        },
        { responseType: 'arraybuffer' },
      );
      const buffer = Buffer.from(res.data as ArrayBuffer);
      return {
        mime: meta.data.mimeType || 'application/octet-stream',
        dataBase64: buffer.toString('base64'),
      };
    } catch (e) {
      this.logger.warn(
        `Drive download ${fileId}: ${(e as Error).message}`,
      );
      return null;
    }
  }
}
