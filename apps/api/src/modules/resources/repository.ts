import { and, asc, count, desc, eq, inArray, isNull, like, or, sql, type SQL } from 'drizzle-orm';
import { config } from '../../config/env.js';
import { db, firstRow } from '../../db/index.js';
import { getTypeMeta } from '../dict/validator.js';
import { envSlots, projectEnvironments, resources, type ResourceRow } from '../../db/schema.js';
import type { AttrFilter, resourceQuerySchema } from '@dw/shared';
import type { z } from 'zod';

/**
 * 内部调用方（项目快照、概览最近更新）只关心分页与排序，不必构造属性筛选；
 * 因此这两个字段在这里放宽为可选，缺省即「不筛属性」。
 */
export type ResourceQuery = Omit<
  z.infer<typeof resourceQuerySchema>,
  'attrFilters' | 'attrMode'
> & {
  attrFilters?: AttrFilter[];
  attrMode?: 'and' | 'or';
};

const SORT_COLUMNS = {
  updatedAt: resources.updatedAt,
  createdAt: resources.createdAt,
  name: resources.name,
  code: resources.code,
  type: resources.type,
  environment: resources.environment,
  status: resources.status,
  datacenter: resources.datacenter,
  owner: resources.owner,
} as const;

export interface Paged<T> {
  items: T[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
}

/**
 * 项目维度的作用域：资源的「主归属项目」与「环境槽位引用」是或关系，
 * 因此按项目检索时要把槽位里绑定的资源 id 一并纳入。
 */
export interface ResourceScope {
  slotResourceIds?: number[];
}

/** 属性名只允许标识符形态，内联进 SQL 前再校验一次，杜绝注入 */
const ATTR_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function assertAttrKey(key: string) {
  if (!ATTR_KEY_PATTERN.test(key)) {
    throw new Error(`非法的属性名：${key}`);
  }
}

/**
 * 取 attrs 里某个字段的文本值：PG 用 ->>，SQLite 用 json_extract。
 *
 * 属性名必须内联成字面量，不能走占位符：`->>` 同时有 (jsonb, text) 与
 * (jsonb, integer) 两个重载，DWS 8.2.1（PG 9.2 内核的推断逻辑）无法为
 * `attrs ->> $1` 定出重载而直接报错；本地 PG 14+ 会推断成 text，所以只在
 * DWS 暴露。属性名已由 attrFilterSchema 与 assertAttrKey 双重约束。
 */
function attrText(key: string) {
  assertAttrKey(key);
  return config.db.driver === 'postgres'
    ? sql<string | null>`${resources.attrs} ->> ${sql.raw(`'${key}'`)}`
    : sql<string | null>`json_extract(${resources.attrs}, ${sql.raw(`'$.${key}'`)})`;
}

/**
 * 单条属性筛选：模糊包含或精确等于。
 * 模糊匹配统一转小写比较，避免 PG 的 like 区分大小写、SQLite 不区分造成两端结果不一致；
 * 精确匹配做字面比较（区分大小写），两种驱动语义一致。
 */
function attrLike(expression: SQL, term: string) {
  const pattern = `%${term}%`;
  return config.db.driver === 'postgres'
    ? sql`${expression} ilike ${pattern}`
    : sql`lower(${expression}) like lower(${pattern})`;
}

/** 精确匹配：PG 上给参数显式加 ::text，避免 DWS 在 unknown 参数上纠结重载 */
function attrEquals(expression: SQL, term: string) {
  return config.db.driver === 'postgres'
    ? sql`${expression} = ${term}::text`
    : sql`${expression} = ${term}`;
}

function attrFilterClause(filter: AttrFilter) {
  const expression = attrText(filter.key);
  return filter.match === 'equals'
    ? attrEquals(expression, filter.value)
    : attrLike(sql`coalesce(${expression}, '')`, filter.value);
}

function buildWhere(q: ResourceQuery, scope?: ResourceScope) {
  const clauses = [];
  if (q.q) {
    const term = `%${q.q}%`;
    clauses.push(
      or(
        like(resources.name, term),
        like(resources.code, term),
        like(resources.owner, term),
        like(resources.datacenter, term),
        sql`cast(${resources.attrs} as text) like ${term}`,
        like(resources.remark, term),
      ),
    );
  }
  if (q.type) clauses.push(eq(resources.type, q.type));
  if (q.environment) clauses.push(eq(resources.environment, q.environment));
  if (q.status) clauses.push(eq(resources.status, q.status));
  if (q.datacenter) clauses.push(eq(resources.datacenter, q.datacenter));
  if (q.owner) clauses.push(like(resources.owner, `%${q.owner}%`));
  // 标签支持逗号分隔多值，语义为「同时包含」
  if (q.tag) {
    for (const tag of q.tag
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)) {
      clauses.push(sql`cast(${resources.tags} as text) like ${`%"${tag}"%`}`);
    }
  }
  // 属性筛选：条件之间的「且 / 或」由前端选择，整体再与其余筛选条件取「且」
  if (q.attrFilters?.length) {
    const attrClauses = q.attrFilters.map(attrFilterClause);
    clauses.push(q.attrMode === 'or' ? or(...attrClauses) : and(...attrClauses));
  }
  if (q.unassigned) clauses.push(isNull(resources.projectId));
  // 精确按 id 定位（子资源跳父资源时只看该资源本身）
  if (q.id) clauses.push(eq(resources.id, q.id));
  // 按 id 集合过滤（列表接口与导出共用；导出时由 service 直接按 ids 取数）
  if (q.ids) {
    const ids = q.ids
      .split(',')
      .map(Number)
      .filter((n) => Number.isSafeInteger(n) && n > 0);
    // 全是非法 id 时显式返回空集，避免退化成「不过滤」
    clauses.push(ids.length > 0 ? inArray(resources.id, ids) : sql`1 = 0`);
  }
  if (q.parentId) clauses.push(eq(resources.parentId, q.parentId));
  if (q.rootOnly) clauses.push(isNull(resources.parentId));

  // 项目维度：主归属 ∪ 槽位引用
  const scopeClauses = [];
  if (q.projectId) scopeClauses.push(eq(resources.projectId, q.projectId));
  if (q.projectEnvId) scopeClauses.push(eq(resources.projectEnvId, q.projectEnvId));
  if (scope?.slotResourceIds?.length)
    scopeClauses.push(inArray(resources.id, scope.slotResourceIds));
  if (scopeClauses.length > 0) clauses.push(or(...scopeClauses));

  return clauses.length ? and(...clauses) : undefined;
}

export const resourceRepository = {
  async list(q: ResourceQuery, scope?: ResourceScope): Promise<Paged<ResourceRow>> {
    const where = buildWhere(q, scope);
    const attrKey = q.sortBy.startsWith('attr:') ? q.sortBy.slice(5) : null;
    const sortExpression = attrKey
      ? attrText(attrKey)
      : SORT_COLUMNS[q.sortBy as keyof typeof SORT_COLUMNS];
    const [{ value: total }] = await db.select({ value: count() }).from(resources).where(where);
    const rows = await db
      .select()
      .from(resources)
      .where(where)
      .orderBy(q.sortOrder === 'asc' ? asc(sortExpression) : desc(sortExpression))
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize);
    const totalPages = Math.max(1, Math.ceil(total / q.pageSize));
    return { items: rows, meta: { page: q.page, pageSize: q.pageSize, total, totalPages } };
  },

  listAll(q: Partial<ResourceQuery> = {}, scope?: ResourceScope): Promise<ResourceRow[]> {
    return db
      .select()
      .from(resources)
      .where(buildWhere(q as ResourceQuery, scope));
  },

  findById(id: number): Promise<ResourceRow | undefined> {
    return firstRow<ResourceRow>(db.select().from(resources).where(eq(resources.id, id)));
  },

  findByCode(code: string): Promise<ResourceRow | undefined> {
    return firstRow<ResourceRow>(db.select().from(resources).where(eq(resources.code, code)));
  },

  async findByIds(ids: number[]): Promise<ResourceRow[]> {
    if (ids.length === 0) return [];
    return db.select().from(resources).where(inArray(resources.id, ids));
  },

  async listChildrenByParentIds(parentIds: number[]): Promise<ResourceRow[]> {
    if (parentIds.length === 0) return [];
    return db.select().from(resources).where(inArray(resources.parentId, parentIds));
  },

  async create(values: typeof resources.$inferInsert): Promise<ResourceRow> {
    const rows = await db.insert(resources).values(values).returning();
    return rows[0]!;
  },

  async update(id: number, values: Partial<typeof resources.$inferInsert>): Promise<ResourceRow> {
    const rows = await db
      .update(resources)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(resources.id, id))
      .returning();
    return rows[0]!;
  },

  async remove(id: number): Promise<void> {
    await db.delete(resources).where(eq(resources.id, id));
  },

  async removeMany(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    await db.delete(resources).where(inArray(resources.id, ids));
  },

  /** 按 IP 精查（attrs JSON 文本匹配），用于 IP 占用检测 */
  async findByIp(ip: string): Promise<ResourceRow[]> {
    return db
      .select()
      .from(resources)
      .where(sql`cast(${resources.attrs} as text) like ${`%"${ip}"%`}`);
  },

  /**
   * 某类型下某个属性在库里实际出现过的值，按出现次数排序。
   * 台账的属性筛选下拉用它，避免用户凭空猜值。
   * 值分布很散（比如 IP 几乎每条都不同）时靠 q 做模糊过滤，否则只看最常见的 limit 个；
   * 未填写的行同样是一条数据，值记为 undefined，由调用方转成空串展示。
   */
  async attrValueCounts(
    type: string,
    key: string,
    options: { q?: string; limit?: number } = {},
  ): Promise<{ items: { value: string; count: number }[]; total: number }> {
    const { q, limit = 50 } = options;
    const expression = attrText(key);
    const conditions = [eq(resources.type, type)];
    if (q) conditions.push(attrLike(expression, q));
    const rows = await db
      .select({
        value: expression,
        total: count(),
        // 分组总数：窗口函数在分组之后、limit 之前计算，省一次 count(distinct) 查询
        groups: sql<number>`count(*) over ()`,
      })
      .from(resources)
      .where(and(...conditions))
      // 按第 1 个选择列分组、按第 2 个（出现次数）排序：都是输出列序号，PG 与 DWS 都认
      .groupBy(sql`1`)
      .orderBy(desc(sql`2`), asc(sql`1`))
      .limit(limit);
    return {
      items: rows.map((row) => ({
        value: row.value == null ? '' : String(row.value),
        count: Number(row.total),
      })),
      total: rows.length > 0 ? Number(rows[0]?.groups ?? rows.length) : 0,
    };
  },

  async countBy(field: 'type' | 'environment' | 'status' | 'datacenter') {
    const column = {
      type: resources.type,
      environment: resources.environment,
      status: resources.status,
      datacenter: resources.datacenter,
    }[field];
    return db
      .select({ key: column, value: count() })
      .from(resources)
      .groupBy(column)
      .orderBy(desc(count()));
  },

  async nextCode(type: string): Promise<string> {
    const prefix = (await getTypeMeta(type)).prefix;
    const [{ value: total }] = await db
      .select({ value: count() })
      .from(resources)
      .where(eq(resources.type, type));
    let seq = total + 1;
    let code = `${prefix}-${String(seq).padStart(4, '0')}`;
    // 并发/历史删除场景下保证唯一
    while (await this.findByCode(code)) {
      seq += 1;
      code = `${prefix}-${String(seq).padStart(4, '0')}`;
    }
    return code;
  },

  async statsCreatedSince(since: Date): Promise<number> {
    const [{ value }] = await db
      .select({ value: count() })
      .from(resources)
      .where(
        sql`${resources.createdAt} >= ${config.db.driver === 'postgres' ? since : since.getTime()}`,
      );
    return value;
  },

  /**
   * 批量统计资源已占用的容量与引用数量：
   * - slotAllocated：被环境槽位申请的容量
   * - childAllocated：被子资源申请的容量
   * 两者之和即「已占用」，一次查询完成，避免列表页逐行统计（N+1）。
   */
  async capacityUsageByResources(
    ids: number[],
  ): Promise<
    Map<
      number,
      { allocated: number; slotCount: number; slotAllocated: number; childAllocated: number }
    >
  > {
    const map = new Map<
      number,
      { allocated: number; slotCount: number; slotAllocated: number; childAllocated: number }
    >();
    if (ids.length === 0) return map;

    const slotRows = await db
      .select({ resourceId: envSlots.resourceId, amount: envSlots.demandAmount })
      .from(envSlots)
      .where(inArray(envSlots.resourceId, ids));
    for (const r of slotRows) {
      if (r.resourceId === null) continue;
      const cur = map.get(r.resourceId) ?? {
        allocated: 0,
        slotCount: 0,
        slotAllocated: 0,
        childAllocated: 0,
      };
      cur.allocated += r.amount ?? 0;
      cur.slotAllocated += r.amount ?? 0;
      cur.slotCount += 1;
      map.set(r.resourceId, cur);
    }

    const childRows = await db
      .select({ parentId: resources.parentId, demand: resources.demandAmount })
      .from(resources)
      .where(inArray(resources.parentId, ids));
    for (const r of childRows) {
      if (r.parentId === null) continue;
      const cur = map.get(r.parentId) ?? {
        allocated: 0,
        slotCount: 0,
        slotAllocated: 0,
        childAllocated: 0,
      };
      cur.allocated += r.demand ?? 0;
      cur.childAllocated += r.demand ?? 0;
      map.set(r.parentId, cur);
    }
    return map;
  },

  /** 直接子资源 */
  async listChildren(parentId: number): Promise<ResourceRow[]> {
    return db
      .select()
      .from(resources)
      .where(eq(resources.parentId, parentId))
      .orderBy(asc(resources.id));
  },

  /** 批量取多个父资源下的子资源，避免列表页逐行查询 */
  async listChildrenByParents(parentIds: number[]): Promise<ResourceRow[]> {
    if (parentIds.length === 0) return [];
    return db.select().from(resources).where(inArray(resources.parentId, parentIds));
  },

  /** 子资源申请量合计（父资源容量校验用） */
  async sumChildDemand(parentId: number): Promise<number> {
    const rows = await db
      .select({ demand: resources.demandAmount })
      .from(resources)
      .where(eq(resources.parentId, parentId));
    return rows.reduce((sum, r) => sum + (r.demand ?? 0), 0);
  },

  /** 祖先链（由近及远），用于容量同步校验与「从子资源回到父资源」 */
  async ancestorsOf(id: number): Promise<ResourceRow[]> {
    const out: ResourceRow[] = [];
    const seen = new Set<number>([id]);
    let current = await this.findById(id);
    while (current?.parentId) {
      if (seen.has(current.parentId)) break;
      const parent = await this.findById(current.parentId);
      if (!parent) break;
      seen.add(parent.id);
      out.push(parent);
      current = parent;
    }
    return out;
  },

  /** 子资源 id 集合（含多层），用于阻止把父资源挂到自己的后代下形成环 */
  async descendantIds(id: number): Promise<number[]> {
    const out: number[] = [];
    const queue = [id];
    const seen = new Set<number>([id]);
    while (queue.length > 0) {
      const current = queue.shift()!;
      const children = await this.listChildren(current);
      for (const child of children) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        out.push(child.id);
        queue.push(child.id);
      }
    }
    return out;
  },

  /** 所有标签及出现次数（概览里的标签云、台账筛选下拉） */
  async tagCounts(): Promise<{ tag: string; count: number }[]> {
    const rows = await db.select({ tags: resources.tags }).from(resources);
    const counter = new Map<string, number>();
    for (const r of rows) {
      for (const tag of r.tags ?? []) counter.set(tag, (counter.get(tag) ?? 0) + 1);
    }
    return [...counter.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-CN'));
  },
};

/* ------------------------------------------------------------------ *
 * 资源引用明细：某个资源被哪些项目 / 项目环境 / 槽位引用
 * ------------------------------------------------------------------ */

export interface ResourceSlotRefRow {
  slotId: number;
  slotRole: string;
  amount: number | null;
  envId: number;
  envName: string;
  environment: string;
  projectId: number | null;
  startAt: Date | null;
  endAt: Date | null;
  renewCount: number;
}

export const resourceRefRepository = {
  /** 某资源被哪些环境槽位引用（含项目 / 环境信息、申请量与占用期限） */
  async listByResource(resourceId: number): Promise<ResourceSlotRefRow[]> {
    const rows = await db
      .select({
        slotId: envSlots.id,
        slotRole: envSlots.slotRole,
        amount: envSlots.demandAmount,
        envId: projectEnvironments.id,
        envName: projectEnvironments.name,
        environment: projectEnvironments.environment,
        projectId: projectEnvironments.projectId,
        startAt: envSlots.startAt,
        endAt: envSlots.endAt,
        renewCount: envSlots.renewCount,
      })
      .from(envSlots)
      .innerJoin(projectEnvironments, eq(projectEnvironments.id, envSlots.environmentId))
      .where(eq(envSlots.resourceId, resourceId))
      .orderBy(asc(envSlots.startAt), asc(envSlots.id));
    return rows;
  },

  /** 批量：多个资源各自的引用明细 */
  async listByResources(resourceIds: number[]): Promise<Map<number, ResourceSlotRefRow[]>> {
    const map = new Map<number, ResourceSlotRefRow[]>();
    if (resourceIds.length === 0) return map;
    const rows = await db
      .select({
        resourceId: envSlots.resourceId,
        slotId: envSlots.id,
        slotRole: envSlots.slotRole,
        amount: envSlots.demandAmount,
        envId: projectEnvironments.id,
        envName: projectEnvironments.name,
        environment: projectEnvironments.environment,
        projectId: projectEnvironments.projectId,
        startAt: envSlots.startAt,
        endAt: envSlots.endAt,
        renewCount: envSlots.renewCount,
      })
      .from(envSlots)
      .innerJoin(projectEnvironments, eq(projectEnvironments.id, envSlots.environmentId))
      .where(inArray(envSlots.resourceId, resourceIds))
      .orderBy(asc(envSlots.startAt), asc(envSlots.id));
    for (const r of rows) {
      if (r.resourceId === null) continue;
      const list = map.get(r.resourceId) ?? [];
      list.push({
        slotId: r.slotId,
        slotRole: r.slotRole,
        amount: r.amount,
        envId: r.envId,
        envName: r.envName,
        environment: r.environment,
        projectId: r.projectId,
        startAt: r.startAt,
        endAt: r.endAt,
        renewCount: r.renewCount,
      });
      map.set(r.resourceId, list);
    }
    return map;
  },
};
