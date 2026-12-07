import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Sale } from '../entities/sale.entity';
import { SaleDocument } from '../entities/sale-document.entity';
import { SaleStatus } from '../enums/sale-status.enum';
import { DocumentKind } from '../enums/document-kind.enum';

const PEOPLE = {
  holder: true,
  secondContact: true,
  substituteHolder: true,
  beneficiaries: true,
} as const;

const LIST_STATUSES = [
  SaleStatus.COMPLETED,
  SaleStatus.PENDING_VALIDATION,
  SaleStatus.PENDING_CORRECTION,
  SaleStatus.PENDING_CORRECTION_REVIEW,
  SaleStatus.PENDING_SIGNATURE,
  SaleStatus.PENDING_PAYMENT,
  SaleStatus.REJECTED,
];

const FOLDED_NAME = `translate(lower(coalesce(s.titular_name, '')), 'áéíóúüñ', 'aeiouun')`;
const FOLDED_CONTRATO = `translate(lower(coalesce(s.contrato, '')), 'áéíóúüñ', 'aeiouun')`;

export type SellerSaleListFilter = {
  createdFrom?: Date;
  createdTo?: Date;
  client?: string;
  query?: string;
};

export type MonitorSaleListFilter = {
  createdFrom?: Date;
  createdTo?: Date;
  sellerId?: number;
  statuses?: string[];
  client?: string;
};

function foldSearch(value: string | undefined): string {
  return (value || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim();
}

const CONCILIATION_STATUSES = [
  SaleStatus.COMPLETED,
  SaleStatus.PENDING_VALIDATION,
  SaleStatus.PENDING_CORRECTION,
  SaleStatus.PENDING_CORRECTION_REVIEW,
  SaleStatus.PENDING_SIGNATURE,
  SaleStatus.PENDING_PAYMENT,
];

const KEEP_BASE64_KINDS = new Set<DocumentKind>([
  DocumentKind.FIRMA,
  DocumentKind.TICKET_PAGO,
]);

function sortBeneficiaries(sale: Sale) {
  sale.beneficiaries = [...(sale.beneficiaries ?? [])].sort(
    (a, b) => a.sortOrder - b.sortOrder,
  );
}

@Injectable()
export class SalesRepository {
  constructor(
    @InjectRepository(Sale)
    private readonly repo: Repository<Sale>,
    @InjectRepository(SaleDocument)
    private readonly documents: Repository<SaleDocument>,
  ) {}

  create(): Sale {
    return this.repo.create();
  }

  save(sale: Sale): Promise<Sale> {
    return this.repo.save(sale);
  }

  /**
   * Actualiza la venta y personas sin reescribir `sale_documents`
   * (evita volcar o pisar `data_base64`).
   */
  async saveWithoutDocuments(sale: Sale): Promise<Sale> {
    const docs = sale.documents;
    Reflect.deleteProperty(sale, 'documents');
    try {
      return await this.repo.save(sale);
    } finally {
      if (docs !== undefined) sale.documents = docs;
    }
  }

  saveDocument(doc: SaleDocument): Promise<SaleDocument> {
    return this.documents.save(doc);
  }

  removeDocument(doc: SaleDocument): Promise<SaleDocument> {
    return this.documents.remove(doc);
  }

  /** Personas + docs: base64 solo si aún no está en Drive (o firma/ticket). */
  findById(id: number): Promise<Sale | null> {
    return this.loadSale(id, false);
  }

  /** Incluye todos los binarios (firma → Drive / sync Odoo). */
  findByIdWithFiles(id: number): Promise<Sale | null> {
    return this.loadSale(id, true);
  }

  /** Reutilizar captura: busca en todas las ventas por nombre/CURP/celular. */
  async searchReferencesByName(q: string, limit = 20): Promise<Sale[]> {
    const tokens = q
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 4)
      .map((token) => token.replace(/[%_\\]/g, ''));
    if (!tokens.length) return [];

    const cap = Math.min(Math.max(limit || 20, 1), 50);
    const qb = this.repo
      .createQueryBuilder('s')
      .leftJoin('s.holder', 'h')
      .select('s.id', 'id')
      .addSelect('s.updated_at', 'updated_at')
      .where(
        '(s.status != :draft OR s.draft_expires_at IS NULL OR s.draft_expires_at > :now)',
        { draft: SaleStatus.DRAFT, now: new Date() },
      );

    tokens.forEach((token, i) => {
      const like = `%${token}%`;
      qb.andWhere(
        `(
          s.titular_name ILIKE :t${i}
          OR h.nombres ILIKE :t${i}
          OR h.apellido_paterno ILIKE :t${i}
          OR h.apellido_materno ILIKE :t${i}
          OR h.curp ILIKE :t${i}
          OR h.celular1 ILIKE :t${i}
          OR h.celular2 ILIKE :t${i}
          OR CAST(s.id AS TEXT) = :id${i}
        )`,
        { [`t${i}`]: like, [`id${i}`]: token },
      );
    });

    const rows = await qb.orderBy('s.updated_at', 'DESC').take(cap).getRawMany();
    const ids = rows
      .map((row) => Number(row.id))
      .filter((id) => Number.isFinite(id) && id > 0);
    if (!ids.length) return [];

    const sales = await this.repo.find({
      where: { id: In(ids) },
      relations: PEOPLE,
      relationLoadStrategy: 'query',
    });
    const byId = new Map(sales.map((sale) => [sale.id, sale]));
    const ordered = ids
      .map((id) => byId.get(id))
      .filter((sale): sale is Sale => Boolean(sale));
    for (const sale of ordered) sortBeneficiaries(sale);
    return ordered;
  }

  /** Listado del vendedor: solo fila `sales`, acotado por fecha y cliente. */
  findSummariesBySellerId(
    sellerId: number,
    filter?: SellerSaleListFilter,
  ): Promise<Sale[]> {
    const qb = this.repo
      .createQueryBuilder('s')
      .where('s.seller_id = :sellerId', { sellerId });

    if (filter?.createdFrom) {
      qb.andWhere('s.created_at >= :createdFrom', {
        createdFrom: filter.createdFrom,
      });
    }
    if (filter?.createdTo) {
      qb.andWhere('s.created_at < :createdTo', { createdTo: filter.createdTo });
    }

    const client = foldSearch(filter?.client);
    const query = foldSearch(filter?.query);
    if (client) {
      qb.andWhere(`${FOLDED_NAME} = :client`, { client });
    } else if (query) {
      const folio = query.match(/^d-(\d+)$/);
      const id = folio
        ? Number(folio[1])
        : /^\d+$/.test(query)
          ? Number(query)
          : 0;
      qb.andWhere(
        `(${FOLDED_NAME} LIKE :like OR ${FOLDED_CONTRATO} LIKE :like OR (:saleId > 0 AND s.id = :saleId))`,
        { like: `%${query}%`, saleId: id },
      );
    }

    return qb.orderBy('s.updated_at', 'DESC').getMany();
  }

  findForMonitor(filter?: MonitorSaleListFilter): Promise<Sale[]> {
    const statuses = filter?.statuses?.length ? filter.statuses : LIST_STATUSES;
    const qb = this.repo
      .createQueryBuilder('s')
      .select([
        's.id',
        's.sellerId',
        's.sellerName',
        's.status',
        's.amount',
        's.titularName',
        's.contrato',
        's.odooPartnerId',
        's.odooSaleOrderId',
        's.odooReceptionSynced',
        's.draftExpiresAt',
        's.createdAt',
        's.updatedAt',
        's.driveFolderUrl',
        's.driveFolderPath',
        's.precioPlan',
        's.promocionDescuento',
        's.anticipo',
        's.saldo',
      ])
      .where('s.status IN (:...statuses)', { statuses });

    if (filter?.createdFrom) {
      qb.andWhere('s.created_at >= :createdFrom', {
        createdFrom: filter.createdFrom,
      });
    }
    if (filter?.createdTo) {
      qb.andWhere('s.created_at < :createdTo', { createdTo: filter.createdTo });
    }
    if (filter?.sellerId) {
      qb.andWhere('s.seller_id = :sellerId', { sellerId: filter.sellerId });
    }
    const client = foldSearch(filter?.client);
    if (client) {
      qb.andWhere(`${FOLDED_NAME} LIKE :clientLike`, {
        clientLike: `%${client}%`,
      });
    }

    return qb.orderBy('s.updated_at', 'DESC').getMany();
  }

  /** Filas ligeras para los indicadores de Inicio. Sin documentos. */
  async dashboardRows(filter?: {
    createdFrom?: Date;
    createdTo?: Date;
  }): Promise<
    Array<{
      status: string;
      sellerName: string | null;
      origen: string | null;
      planKind: string | null;
      funepet: boolean | null;
      estatus: string | null;
      branchName: string | null;
      synced: boolean | null;
      quoteId: number | null;
      createdAt: Date | string;
      amount: string | null;
      precioPlan: string | null;
      anticipo: string | null;
      saldo: string | null;
    }>
  > {
    const qb = this.repo
      .createQueryBuilder('s')
      .select('s.status', 'status')
      .addSelect('s.seller_name', 'sellerName')
      .addSelect('s.origen_venta', 'origen')
      .addSelect('s.plan_kind', 'planKind')
      .addSelect('s.funepet', 'funepet')
      .addSelect('s.estatus', 'estatus')
      .addSelect('s.branch_name', 'branchName')
      .addSelect('s.odoo_reception_synced', 'synced')
      .addSelect('s.odoo_sale_order_id', 'quoteId')
      .addSelect('s.created_at', 'createdAt')
      .addSelect('s.amount', 'amount')
      .addSelect('s.precio_plan', 'precioPlan')
      .addSelect('s.anticipo', 'anticipo')
      .addSelect('s.saldo', 'saldo')
      .where('s.status IN (:...statuses)', { statuses: LIST_STATUSES });
    if (filter?.createdFrom) {
      qb.andWhere('s.created_at >= :createdFrom', {
        createdFrom: filter.createdFrom,
      });
    }
    if (filter?.createdTo) {
      qb.andWhere('s.created_at < :createdTo', { createdTo: filter.createdTo });
    }
    const rows = await qb.getRawMany<Record<string, unknown>>();
    const pick = (row: Record<string, unknown>, key: string) =>
      row[key] ?? row[key.toLowerCase()];
    return rows.map((row) => ({
      status: String(pick(row, 'status') ?? ''),
      sellerName: (pick(row, 'sellerName') as string | null) ?? null,
      origen: (pick(row, 'origen') as string | null) ?? null,
      planKind: (pick(row, 'planKind') as string | null) ?? null,
      funepet: (pick(row, 'funepet') as boolean | null) ?? null,
      estatus: (pick(row, 'estatus') as string | null) ?? null,
      branchName: (pick(row, 'branchName') as string | null) ?? null,
      synced: (pick(row, 'synced') as boolean | null) ?? null,
      quoteId: (pick(row, 'quoteId') as number | null) ?? null,
      createdAt: (pick(row, 'createdAt') as Date | string) ?? '',
      amount: (pick(row, 'amount') as string | null) ?? null,
      precioPlan: (pick(row, 'precioPlan') as string | null) ?? null,
      anticipo: (pick(row, 'anticipo') as string | null) ?? null,
      saldo: (pick(row, 'saldo') as string | null) ?? null,
    }));
  }

  /** Vendedores que tienen ventas, sin traer cada venta. */
  async findMonitorSellerOptions(): Promise<{ id: number; name: string }[]> {
    const rows = await this.repo
      .createQueryBuilder('s')
      .select('s.seller_id', 'id')
      .addSelect('MAX(s.seller_name)', 'name')
      .where('s.status IN (:...statuses)', { statuses: LIST_STATUSES })
      .groupBy('s.seller_id')
      .orderBy('MAX(s.seller_name)', 'ASC')
      .getRawMany<{ id: string; name: string | null }>();
    return rows
      .map((row) => ({
        id: Number(row.id),
        name: (row.name || '').trim() || `Vendedor #${row.id}`,
      }))
      .filter((row) => Number.isFinite(row.id) && row.id > 0);
  }

  findForConciliation(): Promise<Sale[]> {
    return this.repo.find({
      where: { status: In(CONCILIATION_STATUSES) },
      relations: { holder: true },
      order: { updatedAt: 'DESC' },
    });
  }

  countActiveDrafts(sellerId: number, now: Date, ttlHours = 24): Promise<number> {
    const hours = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours : 24;
    const cutoff = new Date(now.getTime() - hours * 60 * 60 * 1000);
    return this.repo
      .createQueryBuilder('s')
      .where('s.seller_id = :sellerId', { sellerId })
      .andWhere('s.status = :status', { status: SaleStatus.DRAFT })
      .andWhere('s.created_at >= :cutoff', { cutoff })
      .andWhere('(s.draft_expires_at IS NULL OR s.draft_expires_at > :now)', {
        now,
      })
      .getCount();
  }

  async deleteExpiredDrafts(now: Date, ttlHours: number): Promise<number> {
    const hours = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours : 24;
    const cutoff = new Date(now.getTime() - hours * 60 * 60 * 1000);
    const result = await this.repo
      .createQueryBuilder()
      .delete()
      .from(Sale)
      .where('status = :status', { status: SaleStatus.DRAFT })
      .andWhere('(draft_expires_at < :now OR created_at < :cutoff)', {
        now,
        cutoff,
      })
      .execute();
    return result.affected ?? 0;
  }

  async deleteById(id: number): Promise<void> {
    await this.repo.delete(id);
  }

  private async loadSale(
    id: number,
    withBase64: boolean,
  ): Promise<Sale | null> {
    const sale = await this.repo.findOne({
      where: { id },
      relations: PEOPLE,
      relationLoadStrategy: 'query',
    });
    if (!sale) return null;
    sortBeneficiaries(sale);
    sale.documents = await this.loadDocuments(id, withBase64);
    return sale;
  }

  private async loadDocuments(
    saleId: number,
    withBase64: boolean,
  ): Promise<SaleDocument[]> {
    if (withBase64) {
      return this.documents.find({ where: { saleId } });
    }

    const docs = await this.documents.find({
      where: { saleId },
      select: {
        id: true,
        saleId: true,
        kind: true,
        name: true,
        mime: true,
        driveFileId: true,
        driveFileUrl: true,
      },
    });

    const needIds = docs
      .filter((d) => !d.driveFileId || KEEP_BASE64_KINDS.has(d.kind))
      .map((d) => d.id);
    if (!needIds.length) return docs;

    const withData = await this.documents.find({
      where: { id: In(needIds) },
      select: { id: true, dataBase64: true },
    });
    const byId = new Map(withData.map((d) => [d.id, d.dataBase64]));
    for (const d of docs) {
      if (byId.has(d.id)) d.dataBase64 = byId.get(d.id) ?? null;
    }
    return docs;
  }
}
