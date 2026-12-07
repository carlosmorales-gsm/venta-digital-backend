import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { SalesService } from './sales.service';
import {
  CurrentUser,
  AuthUserPayload,
} from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { UserType } from '../../common/enums/user-type.enum';
import { PermissionCode } from '../../common/constants/permissions.constants';
import { UsersService } from '../users/users.service';
import {
  SavePaymentDto,
  RefreshSignDocumentsDto,
  SignSaleDto,
  UpsertSaleDto,
} from './dto/sale-form.dto';
import { SubmitCorrectionDto } from './dto/submit-correction.dto';
import { SendSignLinkDto } from './dto/send-sign-link.dto';

@Controller('sales')
@UseGuards(AuthGuard('jwt'), RolesGuard, PermissionsGuard)
export class SalesController {
  constructor(
    private readonly salesService: SalesService,
    private readonly usersService: UsersService,
  ) {}

  /** Listado: el JWT define el alcance (vendedor = propias, mesa = global). */
  @Get()
  @Roles(UserType.VENDEDOR, UserType.MONITOR, UserType.ADMIN)
  list(
    @CurrentUser() user: AuthUserPayload,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('client') client?: string,
    @Query('q') query?: string,
    @Query('timeZone') timeZone?: string,
    @Query('sellerId') sellerId?: string,
    @Query('status') status?: string,
  ) {
    if (user.type === UserType.VENDEDOR) {
      return this.salesService.listOwnSales(user.userId, {
        dateFrom,
        dateTo,
        client,
        query,
        timeZone,
      });
    }
    if (
      user.type !== UserType.ADMIN &&
      !user.permissions.includes(PermissionCode.VENTAS_VER)
    ) {
      throw new ForbiddenException('No tiene permisos suficientes');
    }
    const parsedSeller = Number(sellerId);
    return this.salesService.listAllSales({
      dateFrom,
      dateTo,
      sellerId:
        Number.isFinite(parsedSeller) && parsedSeller > 0
          ? parsedSeller
          : undefined,
      status,
      client: (client || query || '').trim() || undefined,
      timeZone,
    });
  }

  /** Indicadores de Inicio. Solo el administrador con el check activo. */
  @Get('dashboard')
  @Roles(UserType.ADMIN)
  async dashboard(
    @CurrentUser() user: AuthUserPayload,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('timeZone') timeZone?: string,
  ) {
    const fresh = await this.usersService.findById(user.userId);
    if (
      fresh.type !== UserType.ADMIN ||
      !fresh.permissions.includes(PermissionCode.DASHBOARD_VER)
    ) {
      throw new ForbiddenException('No tiene permisos suficientes');
    }
    return this.salesService.dashboard({ dateFrom, dateTo, timeZone });
  }

  /** Busca ventas de cualquier vendedor para precargar titular / contactos. */
  @Get('reuse')
  @Roles(UserType.VENDEDOR)
  reuse(@Query('q') q?: string, @Query('limit') limit?: string) {
    return this.salesService.searchReferences(
      q,
      limit ? Number(limit) : 20,
    );
  }

  @Get(':id')
  @Roles(UserType.VENDEDOR, UserType.MONITOR, UserType.ADMIN)
  getOne(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
  ) {
    return this.salesService.getOne(id, user);
  }

  @Post('drafts')
  @Roles(UserType.VENDEDOR)
  createDraft(
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: UpsertSaleDto,
  ) {
    return this.salesService.createDraft(user, dto);
  }

  @Patch(':id/draft')
  @Roles(UserType.VENDEDOR)
  updateDraft(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: UpsertSaleDto,
  ) {
    return this.salesService.updateDraft(id, user, dto);
  }

  /** Finaliza captura (sin pago ni firma). */
  @Post('finalize')
  @Roles(UserType.VENDEDOR)
  finalizeNew(
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: UpsertSaleDto,
  ) {
    return this.salesService.finalizeCapture(null, user, dto);
  }

  @Post(':id/finalize')
  @Roles(UserType.VENDEDOR)
  finalizeExisting(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: UpsertSaleDto,
  ) {
    return this.salesService.finalizeCapture(id, user, dto);
  }

  /** Compat con front anterior. */
  @Post('submit')
  @Roles(UserType.VENDEDOR)
  submitNew(
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: UpsertSaleDto,
  ) {
    return this.salesService.finalizeCapture(null, user, dto);
  }

  @Post(':id/submit')
  @Roles(UserType.VENDEDOR)
  submitExisting(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: UpsertSaleDto,
  ) {
    return this.salesService.finalizeCapture(id, user, dto);
  }

  @Patch(':id/payment')
  @Roles(UserType.VENDEDOR)
  savePayment(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: SavePaymentDto,
  ) {
    return this.salesService.savePayment(id, user, dto);
  }

  /** Mesa reenvía el enlace para que el titular firme de nuevo. */
  @Post(':id/resend-sign-link')
  @Roles(UserType.MONITOR, UserType.ADMIN)
  resendSignLink(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: SendSignLinkDto,
    @Headers('origin') origin?: string,
    @Headers('referer') referer?: string,
  ) {
    if (
      user.type === UserType.MONITOR &&
      !user.permissions.includes(PermissionCode.VENTAS_VER)
    ) {
      throw new ForbiddenException('No tiene permisos suficientes');
    }
    return this.salesService.resendClientSignLink(id, user, [
      dto.frontUrl,
      origin,
      referer,
    ]);
  }

  /** Correo aparte del ticket, con el enlace para que el cliente firme. */
  @Post(':id/sign-link')
  @Roles(UserType.VENDEDOR)
  sendSignLink(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: SendSignLinkDto,
    @Headers('origin') origin?: string,
    @Headers('referer') referer?: string,
  ) {
    return this.salesService.sendClientSignLink(id, user, [
      dto.frontUrl,
      origin,
      referer,
    ]);
  }

  /** Reenvía el expediente a Odoo. Mesa de control, o el admin si entró como vendedor. */
  @Post(':id/sync')
  @Roles(UserType.VENDEDOR, UserType.MONITOR, UserType.ADMIN)
  syncSale(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
  ) {
    if (
      user.type === UserType.MONITOR &&
      !user.permissions.includes(PermissionCode.VENTAS_VER)
    ) {
      throw new ForbiddenException('No tiene permisos suficientes');
    }
    return this.salesService.syncSaleForAdmin(id, user);
  }

  @Post(':id/correction')
  @Roles(UserType.VENDEDOR)
  submitCorrection(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: SubmitCorrectionDto,
  ) {
    return this.salesService.submitSellerCorrection(id, user, dto.values);
  }

  /** Firma guardada, para volver a estampar los documentos. */
  @Get(':id/firma')
  @Roles(UserType.MONITOR, UserType.ADMIN)
  signImage(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
  ) {
    return this.salesService.signImageForRefresh(id, user);
  }

  /** Regenera carátula y cartas, y restaura en Drive los archivos subidos. */
  @Post(':id/refresh-sign-documents')
  @Roles(UserType.MONITOR, UserType.ADMIN)
  refreshSignDocuments(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: RefreshSignDocumentsDto,
  ) {
    return this.salesService.refreshSignDocuments(id, user, dto);
  }

  @Post(':id/sign')
  @Roles(UserType.VENDEDOR)
  sign(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
    @Body() dto: SignSaleDto,
  ) {
    return this.salesService.signSale(id, user, dto);
  }

  @Delete(':id')
  @Roles(UserType.VENDEDOR)
  deleteDraft(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUserPayload,
  ) {
    return this.salesService.deleteDraft(id, user);
  }
}
