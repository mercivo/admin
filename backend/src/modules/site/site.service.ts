import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resolver, resolveCname, resolveTxt } from 'dns/promises';
import { randomBytes } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { Site } from './site.entity';
import { SiteDomain } from './site-domain.entity';
import { SiteVersion } from './site-version.entity';
import { Tenant } from './tenant.entity';
import { Product } from '../product/product.entity';
import { AppConfig } from '../workspace/app-config.entity';
import { CreateDomainDto, CreateSiteDto, SiteVersionQueryDto, UpdateSiteDto } from './site.dto';
import { ProductCategory } from '../product-category/product-category.entity';
import { Warehouse } from '../inventory/inventory.entity';
import { ANTD_LOCALE_SET } from '../../common/constants/antd-locales';
import { TranslationService } from '../translation/translation.service';
import { pageLimit, pageOffset, pageResult } from '../../common/dto/page-query.dto';
import { CloudflareCustomHostname, CloudflareCustomHostnameService } from './cloudflare-custom-hostname.service';
import { cnameChainIncludes, isApexHostname, normalizeDomainInput } from './domain-hostname';

@Injectable()
export class SiteService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SiteService.name);
  private domainSyncTimer?: ReturnType<typeof setInterval>;

  constructor(
    @InjectRepository(Tenant) private readonly tenantRepo: Repository<Tenant>,
    @InjectRepository(Site) private readonly siteRepo: Repository<Site>,
    @InjectRepository(SiteDomain) private readonly domainRepo: Repository<SiteDomain>,
    @InjectRepository(SiteVersion) private readonly versionRepo: Repository<SiteVersion>,
    @InjectRepository(Product) private readonly productRepo: Repository<Product>,
    @InjectRepository(AppConfig) private readonly configRepo: Repository<AppConfig>,
    @InjectRepository(ProductCategory) private readonly productCategoryRepo: Repository<ProductCategory>,
    @InjectRepository(Warehouse) private readonly warehouseRepo: Repository<Warehouse>,
    private readonly config: ConfigService,
    private readonly translations: TranslationService,
    private readonly customHostnames: CloudflareCustomHostnameService,
  ) {}

  onModuleInit() {
    if (!this.customHostnames.isConfigured()) return;
    this.domainSyncTimer = setInterval(() => void this.reconcileDomains(), 60_000);
    this.domainSyncTimer.unref();
    void this.reconcileDomains();
  }

  onModuleDestroy() {
    if (this.domainSyncTimer) clearInterval(this.domainSyncTimer);
  }

  listTenants(tenantId: string) { return this.tenantRepo.find({ where: { id: tenantId } }); }
  listSites(tenantId: string) { return this.siteRepo.find({ where: { tenantId }, order: { createdAt: 'ASC' } }); }
  async createSite(dto: CreateSiteDto & { tenantId: string }) {
    const tenant = await this.tenantRepo.findOne({ where: { id: dto.tenantId } });
    if (!tenant) throw new ForbiddenException('商户不存在或已停用');
    if (await this.siteRepo.count({ where: { tenantId: dto.tenantId } }) >= 1) throw new BadRequestException('每个商户仅支持一个独立站');
    const site = await this.siteRepo.save(this.siteRepo.create(dto));
    await this.warehouseRepo.save(this.warehouseRepo.create({ tenantId: dto.tenantId, siteId: site.id, code: 'DEFAULT', name: '默认仓库', contact: '', phone: '', address: '', status: 'active', isDefault: true }));
    return site;
  }
  async updateSite(id: string, dto: UpdateSiteDto, tenantId: string) {
    const site = await this.getSite(id, tenantId);
    if ((dto.defaultLanguage && !ANTD_LOCALE_SET.has(dto.defaultLanguage)) || dto.supportedLanguages?.some(language => !ANTD_LOCALE_SET.has(language))) throw new BadRequestException('语言编码必须使用 Ant Design 支持的 locale');
    if (dto.supportedLanguages && !dto.supportedLanguages.includes(dto.defaultLanguage || site.defaultLanguage)) throw new BadRequestException('支持语言必须包含站点默认语言');
    return this.siteRepo.save(Object.assign(site, dto));
  }
  async listDomains(siteId: string, tenantId: string) {
    await this.getSite(siteId, tenantId);
    const domains = await this.domainRepo.createQueryBuilder('domain').addSelect('domain.verificationToken').where('domain.siteId = :siteId', { siteId }).orderBy('domain.isPrimary', 'DESC').getMany();
    return domains.map(domain => this.domainDetails(domain));
  }
  async addDomain(siteId: string, dto: CreateDomainDto, tenantId: string) {
    await this.getSite(siteId, tenantId);
    let normalized: ReturnType<typeof normalizeDomainInput>;
    try { normalized = normalizeDomainInput(dto.hostname); }
    catch (error) { throw new BadRequestException(error instanceof Error ? error.message : '请输入有效域名'); }
    const { hostname, requestedHostname } = normalized;
    const isLocal = hostname.endsWith('.localhost') || hostname === 'localhost';
    const existing = await this.domainRepo.createQueryBuilder('domain').addSelect('domain.verificationToken').where('domain.hostname = :hostname', { hostname }).getMany();
    const sameSite = existing.find(item => item.siteId === siteId);
    if (sameSite) return this.domainDetails(sameSite);
    if (existing.some(item => !item.verificationToken)) throw new BadRequestException('该域名已被其他站点绑定');
    const wantsPrimary = dto.isPrimary ?? false;
    const domain = await this.domainRepo.save(this.domainRepo.create({ siteId, hostname, requestedHostname, isPrimary: isLocal && wantsPrimary, primaryRequested: !isLocal && wantsPrimary, sslStatus: isLocal ? 'active' : 'pending', status: isLocal ? 'active' : 'pending_verification', verifiedAt: isLocal ? new Date() : null, verificationToken: isLocal ? null : randomBytes(24).toString('hex'), providerHostnameId: null, providerError: null, providerSyncedAt: null, providerValidationRecords: null }));
    return this.domainDetails(domain);
  }
  async verifyDomain(id: string, tenantId: string) {
    const domain = await this.domainRepo.createQueryBuilder('domain').addSelect('domain.verificationToken').where('domain.id = :id', { id }).getOne();
    if (!domain) throw new NotFoundException('Domain not found');
    await this.getSite(domain.siteId, tenantId);
    if (domain.verificationToken) {
      const recordName = `_mercivo-verification.${domain.hostname}`;
      let records: string[][] = [];
      try {
        records = await resolveTxt(recordName);
      } catch {
        // Docker 内置 DNS 可能缓存首次查询的 NXDOMAIN，使用公共 DNS 复核可避免记录已生效却误报。
        const resolver = new Resolver();
        resolver.setServers(['1.1.1.1', '8.8.8.8']);
        try { records = await resolver.resolveTxt(recordName); } catch { throw new BadRequestException('未检测到域名验证 TXT 记录'); }
      }
      const expected = `mercivo-site-verification=${domain.verificationToken}`;
      if (!records.some(record => record.join('') === expected)) throw new BadRequestException('域名验证 TXT 记录不匹配');
      try {
        await this.domainRepo.manager.transaction(async manager => {
          const repository = manager.getRepository(SiteDomain);
          const locked = await repository.createQueryBuilder('domain').addSelect('domain.verificationToken').setLock('pessimistic_write').where('domain.id = :id', { id: domain.id }).getOne();
          if (!locked) throw new NotFoundException('Domain not found');
          if (!locked.verificationToken) return;
          if (locked.verificationToken !== domain.verificationToken) throw new BadRequestException('域名验证记录已变更，请刷新后重试');
          locked.verifiedAt = new Date();
          locked.verificationToken = null;
          locked.status = 'pending_dns';
          locked.providerError = null;
          await repository.save(locked);
          Object.assign(domain, locked);
        });
      } catch (error) {
        if (this.isDuplicateEntry(error)) throw new BadRequestException('该域名已被其他站点绑定');
        throw error;
      }
    }
    return this.domainDetails(await this.provisionOrSyncDomain(domain));
  }
  async removeDomain(id: string, tenantId: string) {
    const domain = await this.domainRepo.findOne({ where: { id } });
    if (!domain) throw new NotFoundException('Domain not found');
    await this.getSite(domain.siteId, tenantId);
    if (domain.providerHostnameId) await this.customHostnames.remove(domain.providerHostnameId);
    await this.domainRepo.delete(id);
  }
  async listVersions(siteId: string, tenantId: string, query: SiteVersionQueryDto) {
    await this.getSite(siteId, tenantId);
    const [items, total] = await this.versionRepo.findAndCount({
      select: { id: true, siteId: true, version: true, status: true, publishedBy: true, publishedAt: true, releaseNote: true },
      where: { siteId },
      order: { version: 'DESC' },
      skip: pageOffset(query),
      take: pageLimit(query),
    });
    return pageResult(items, total, query);
  }

  async publish(siteId: string, publishedBy: string, releaseNote: string, tenantId?: string) {
    const site = await this.getSite(siteId, tenantId);
    const normalizedReleaseNote = releaseNote?.trim();
    if (!normalizedReleaseNote) throw new BadRequestException('请填写发版备注');
    const [products, editor, seo, categoryEntries, currencyConfig, siteMeta] = await Promise.all([
      this.productRepo.find({ where: { siteId, status: 'published' }, order: { createdAt: 'DESC' } }),
      (async () => (await this.configRepo.findOne({ where: { key: `${siteId}:siteEditor` } })) || this.configRepo.findOne({ where: { key: 'siteEditor' } }))(),
      (async () => (await this.configRepo.findOne({ where: { key: `${siteId}:seo` } })) || this.configRepo.findOne({ where: { key: 'seo' } }))(),
      this.productCategoryRepo.find({ where: { siteId, status: 'enabled' }, order: { sort: 'ASC' } }),
      this.configRepo.findOne({ where: { key: `${siteId}:currency` } }),
      this.configRepo.findOne({ where: { key: `${siteId}:site-meta` } }),
    ]);
    const displayCurrency = String(site.defaultCurrency || 'CNY').toUpperCase();
    const missing = products.filter(product => !product.currencyPrices?.[displayCurrency]);
    if (missing.length) throw new BadRequestException(`以下商品缺少 ${displayCurrency} 基础售价：${missing.map(product => `${product.nameZh}（${product.sku}）`).join('、')}`);
    const publishedProducts = products.map(product => {
      const fixedPrice = product.currencyPrices![displayCurrency];
      return { ...product, currencyPrices: undefined, basePrice: fixedPrice.basePrice, levelPrices: fixedPrice.levelPrices, variants: (product.variants || []).map(variant => ({ ...variant, surcharge: Number(variant.surcharges?.[displayCurrency] ?? 0), surcharges: undefined })) };
    });
    const i18n = await this.translations.validateForPublish(siteId);
    const latest = await this.versionRepo.findOne({ where: { siteId }, order: { version: 'DESC' } });
    const categories = categoryEntries.map(({ code, label, parentCode, sort }) => ({ code, label, parentCode, sort }));
    const symbol = ((currencyConfig?.value as any)?.currencies || []).find((item: any) => item.code === displayCurrency)?.symbol || displayCurrency;
    const snapshot = { site: { id: site.id, slug: site.slug, name: site.name, description: String((siteMeta?.value as any)?.description || ''), logoUrl: String((siteMeta?.value as any)?.logoUrl || ''), faviconUrl: String((siteMeta?.value as any)?.faviconUrl || ''), defaultLanguage: site.defaultLanguage, supportedLanguages: site.supportedLanguages || [site.defaultLanguage], defaultCurrency: displayCurrency, currencySymbol: symbol, guestPriceMode: site.guestPriceMode || 'base' }, config: editor?.value || {}, seo: seo?.value || {}, products: publishedProducts, categories, i18n, generatedAt: new Date().toISOString() };
    const version = await this.versionRepo.save(this.versionRepo.create({ siteId, version: (latest?.version || 0) + 1, snapshot, publishedBy, releaseNote: normalizedReleaseNote }));
    site.status = 'published'; site.publishedVersionId = version.id; await this.siteRepo.save(site);
    return version;
  }
  async rollback(siteId: string, versionId: string, tenantId?: string) {
    const site = await this.getSite(siteId, tenantId);
    const version = await this.versionRepo.findOne({ where: { id: versionId, siteId } });
    if (!version) throw new NotFoundException('Site version not found');
    site.publishedVersionId = version.id; site.status = 'published'; await this.siteRepo.save(site); return version;
  }
  async resolvePublished(hostname: string, siteSlug?: string, requestedLanguage?: string) {
    const { site, version } = await this.resolveSiteVersion(hostname, siteSlug, requestedLanguage, true);
    const snapshot = version.snapshot as Record<string, any>;
    const [systemConfig, liveProducts, liveCategoryEntries, liveI18n] = await Promise.all([
      this.configRepo.findOne({ where: { key: `${site.id}:system` } }),
      this.productRepo.find({ where: { siteId: site.id, status: 'published' }, order: { createdAt: 'DESC' } }),
      this.productCategoryRepo.find({ where: { siteId: site.id, status: 'enabled' }, order: { sort: 'ASC' } }),
      this.translations.messages(site.id),
    ]);
    const storefront = (systemConfig?.value as any)?.storefront || {};
    const guestMode = ['base', 'hidden', 'percentage'].includes(storefront.guestPriceMode) ? storefront.guestPriceMode : ((site.guestPriceMode || snapshot.site?.guestPriceMode) === 'hidden' ? 'hidden' : 'base');
    const guestAccessEnabled = storefront.guestAccessEnabled !== false;
    const guestPricePercentage = Math.max(0, Number(storefront.guestPricePercentage) || 100);
    const displayCurrency = String(site.defaultCurrency || snapshot.site?.defaultCurrency || 'CNY').toUpperCase();
    const products = [...liveProducts].sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity)).map((product: Product) => {
      const currencyPrice = product.currencyPrices?.[displayCurrency];
      const basePrice = Number(currencyPrice?.basePrice ?? product.basePrice);
      const priceValue = guestMode === 'percentage' ? basePrice * guestPricePercentage / 100 : basePrice;
      const priceVisible = guestMode !== 'hidden';
      return { ...product, currencyPrices: undefined, basePrice: priceValue, price: priceVisible ? this.calculatePublicPrice(priceValue, product.variants || []) : '', priceVisible, priceSource: guestMode };
    });
    const categories = liveCategoryEntries.map(({ code, label, parentCode, sort }) => ({ code, label, parentCode, sort }));
    const supported = snapshot.site?.supportedLanguages || [snapshot.site?.defaultLanguage || 'zh_CN'];
    const locale = requestedLanguage && supported.includes(requestedLanguage) ? requestedLanguage : snapshot.site?.defaultLanguage || 'zh_CN';
    return { siteId: site.id, versionId: version.id, version: version.version, ...snapshot, locale, site: { ...snapshot.site, guestAccessEnabled, guestPriceMode: guestMode, guestPricePercentage }, products: guestAccessEnabled ? products : [], categories, i18n: liveI18n };
  }
  async resolvePublicSite(hostname: string, siteSlug?: string) {
    return (await this.resolveSiteVersion(hostname, siteSlug)).site;
  }
  async authorizeDomain(hostname: string) {
    try {
      await this.resolveSiteVersion(hostname);
      return true;
    } catch {
      return false;
    }
  }
  async sitemap(hostname: string, siteKey?: string) {
    const { site, version } = await this.resolveSiteVersion(hostname, siteKey);
    const origin = `https://${this.normalizeHost(hostname)}`;
    const basePath = siteKey ? `/${encodeURIComponent(siteKey)}` : '';
    const languages = site.supportedLanguages || [site.defaultLanguage];
    const alternate = languages.map(language => `<xhtml:link rel="alternate" hreflang="${this.xml(language)}" href="${origin}${basePath}/?lang=${this.xml(language)}"/>`).join('');
    return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml"><url><loc>${origin}${basePath}/</loc><lastmod>${new Date(version.publishedAt).toISOString()}</lastmod><changefreq>weekly</changefreq><priority>1.0</priority>${alternate}</url></urlset>`;
  }
  async robots(hostname: string, siteKey?: string) {
    const { version } = await this.resolveSiteVersion(hostname, siteKey);
    const snapshot = version.snapshot as Record<string, any>;
    const noindex = String(snapshot.seo?.robots || 'index,follow').includes('noindex');
    const origin = `https://${this.normalizeHost(hostname)}`;
    const basePath = siteKey ? `/${encodeURIComponent(siteKey)}` : '';
    return `User-agent: *\n${noindex ? 'Disallow: /' : 'Disallow: /api/'}\n${noindex ? '' : 'Allow: /\n'}\nSitemap: ${origin}${basePath}/sitemap.xml\n`;
  }
  private async resolveSiteVersion(hostname: string, siteSlug?: string, requestedLanguage?: string, includeNotice = false) {
    let site: Site | null = null;
    const normalizedHost = this.normalizeHost(hostname);
    if (siteSlug) {
      const previewHosts = (this.config.get<string>('STOREFRONT_PREVIEW_HOSTS') || 'localhost,127.0.0.1').split(',').map(value => this.normalizeHost(value));
      if (!previewHosts.includes(normalizedHost)) throw new BadRequestException('Site preview parameter is not allowed on this host');
      site = await this.siteRepo.findOne({ where: [{ slug: siteSlug }, { tenantId: siteSlug }] });
    }
    if (!site) {
      const domain = await this.domainRepo.findOne({ where: { hostname: normalizedHost, status: 'active' } });
      if (domain) site = await this.siteRepo.findOne({ where: { id: domain.siteId } });
    }
    if (!site || site.status !== 'published' || !site.publishedVersionId) throw new NotFoundException({ errorCode: 'SITE_NOT_FOUND_OR_UNPUBLISHED', message: 'Published site not found' });
    const tenant = await this.tenantRepo.findOne({ where: { id: site.tenantId } });
    if (!tenant || tenant.status !== 'active') throw new NotFoundException({ errorCode: 'SITE_NOT_FOUND_OR_UNPUBLISHED', message: 'Published site not found' });
    if (tenant.expiresAt && tenant.expiresAt.getTime() <= Date.now()) {
      const data = includeNotice ? await this.translations.publicSiteAccessNotice(site.id, 'planExpired', requestedLanguage) : null;
      throw new ForbiddenException({ errorCode: 'SITE_PLAN_EXPIRED', message: 'Tenant plan expired', data });
    }
    if (!(tenant.permissions || []).includes('site.publish')) {
      const data = includeNotice ? await this.translations.publicSiteAccessNotice(site.id, 'publishPermission', requestedLanguage) : null;
      throw new ForbiddenException({ errorCode: 'SITE_PUBLISH_PERMISSION_REQUIRED', message: 'Site publish permission required', data });
    }
    const version = await this.versionRepo.findOne({ where: { id: site.publishedVersionId, siteId: site.id } });
    if (!version) throw new NotFoundException({ errorCode: 'SITE_NOT_FOUND_OR_UNPUBLISHED', message: 'Published version not found' });
    return { site, version };
  }
  private async getSite(id: string, tenantId?: string) { const site = await this.siteRepo.findOne({ where: tenantId ? { id, tenantId } : { id } }); if (!site) throw new NotFoundException(`Site ${id} not found`); return site; }
  private calculatePublicPrice(basePrice: number, variants: NonNullable<Product['variants']>) {
    const safeBase = Math.max(0, Number(basePrice) || 0);
    if (!variants.length) return safeBase.toFixed(2);
    const prices = variants.map(item => safeBase + Math.max(0, Number(item.surcharge) || 0));
    const min = Math.min(...prices).toFixed(2); const max = Math.max(...prices).toFixed(2);
    return min === max ? min : `${min}～${max}`;
  }
  private domainDetails(domain: SiteDomain) {
    const verified = !domain.verificationToken;
    return {
      ...domain,
      requestedHostname: domain.requestedHostname || domain.hostname,
      isApex: isApexHostname(domain.hostname),
      verificationToken: undefined,
      primaryRequested: undefined,
      providerHostnameId: undefined,
      verificationRecord: domain.verificationToken ? { type: 'TXT', name: `_mercivo-verification.${domain.hostname}`, value: `mercivo-site-verification=${domain.verificationToken}` } : null,
      routingRecord: verified ? { type: 'CNAME', name: domain.hostname, value: this.config.get<string>('STOREFRONT_CNAME_TARGET') || 'customers.aihubflux.com' } : null,
    };
  }
  private async reconcileDomains() {
    const domains = await this.domainRepo.find({ where: { status: In(['pending_dns', 'provisioning', 'failed']) }, take: 100, order: { createdAt: 'ASC' } });
    for (const domain of domains) {
      try { await this.provisionOrSyncDomain(domain); }
      catch (error) { this.logger.warn(`Custom hostname sync failed for ${domain.hostname}: ${error instanceof Error ? error.message : 'unknown error'}`); }
    }
  }
  private async provisionOrSyncDomain(domain: SiteDomain) {
    try {
      const remote = domain.providerHostnameId
        ? await this.customHostnames.get(domain.providerHostnameId)
        : await this.customHostnames.create(domain.hostname);
      domain.providerHostnameId = remote.id;
      const routingReady = remote.status === 'active' || await this.hasRoutingRecord(domain.hostname);
      this.applyProviderStatus(domain, remote, routingReady);
    } catch (error) {
      domain.providerError = this.safeProviderError(error);
      domain.providerSyncedAt = new Date();
      await this.domainRepo.save(domain);
      throw error;
    }
    if (domain.status === 'active' && domain.primaryRequested) {
      return this.domainRepo.manager.transaction(async manager => {
        const repository = manager.getRepository(SiteDomain);
        await repository.update({ siteId: domain.siteId, id: Not(domain.id) }, { isPrimary: false });
        domain.isPrimary = true;
        domain.primaryRequested = false;
        return repository.save(domain);
      });
    }
    return this.domainRepo.save(domain);
  }
  private applyProviderStatus(domain: SiteDomain, remote: CloudflareCustomHostname, routingReady = true) {
    const active = remote.status === 'active' && remote.ssl?.status === 'active';
    const failed = ['blocked', 'moved', 'deleted'].includes(remote.status || '') || ['validation_timed_out', 'issuance_timed_out', 'deployment_timed_out'].includes(remote.ssl?.status || '');
    domain.status = active ? 'active' : failed ? 'failed' : routingReady ? 'provisioning' : 'pending_dns';
    if (routingReady && !domain.verifiedAt) domain.verifiedAt = new Date();
    domain.sslStatus = active ? 'active' : failed ? 'failed' : 'pending';
    domain.providerError = failed ? (remote.ssl?.validation_errors?.map(item => item.message).filter(Boolean).join('; ') || 'Cloudflare 域名或证书验证失败').slice(0, 500) : null;
    domain.providerValidationRecords = failed ? this.providerValidationRecords(remote) : null;
    domain.providerSyncedAt = new Date();
  }
  private async hasRoutingRecord(hostname: string) {
    const expected = this.normalizeHost(this.config.get<string>('STOREFRONT_CNAME_TARGET') || 'customers.aihubflux.com');
    if (await cnameChainIncludes(hostname, expected, resolveCname)) return true;
    const resolver = new Resolver();
    resolver.setServers(['1.1.1.1', '8.8.8.8']);
    return cnameChainIncludes(hostname, expected, name => resolver.resolveCname(name));
  }
  private providerValidationRecords(remote: CloudflareCustomHostname) {
    const records: Array<{ type: 'TXT' | 'CNAME'; name: string; value: string }> = [];
    const ownership = remote.ownership_verification;
    if (ownership?.name && ownership.value) records.push({ type: ownership.type?.toUpperCase() === 'CNAME' ? 'CNAME' : 'TXT', name: ownership.name, value: ownership.value });
    for (const record of remote.ssl?.validation_records || []) {
      if (record.txt_name && record.txt_value) records.push({ type: 'TXT', name: record.txt_name, value: record.txt_value });
      if (record.cname_name && record.cname_target) records.push({ type: 'CNAME', name: record.cname_name, value: record.cname_target });
    }
    return records.filter((record, index) => records.findIndex(item => item.type === record.type && item.name === record.name && item.value === record.value) === index);
  }
  private safeProviderError(error: unknown) {
    const message = error instanceof Error ? error.message : 'Cloudflare 自定义域名服务暂时不可用';
    return message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 500);
  }
  private isDuplicateEntry(error: unknown) {
    const candidate = error as { code?: string; errno?: number };
    return candidate?.code === 'ER_DUP_ENTRY' || candidate?.errno === 1062;
  }
  private xml(value: string) { return value.replace(/[<>&'"]/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[char] || char)); }
  private normalizeHost(host: string) { return host.toLowerCase().trim().replace(/^https?:\/\//, '').split('/')[0].split(':')[0]; }
}
