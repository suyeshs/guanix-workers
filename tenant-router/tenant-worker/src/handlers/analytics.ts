/**
 * Analytics Handler
 *
 * Serves pre-computed reporting metrics from the cloud D1 database so that
 * non-POS devices (owner / manager / web) can view reports without direct
 * access to the POS's local SQLite. Sales arrive in D1 across three channels —
 * POS (sales_transactions), web/online (orders), and aggregator
 * (aggregator_orders) — and this endpoint combines all three, shaping the
 * response to exactly match the client's analyticsStore interfaces.
 *
 * GET /analytics/overview?days=30
 */

interface Env {
  DB: D1Database;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Tenant-Id, X-Device-Id',
};

// IST is UTC+5:30. Stored timestamps are UTC instants of real events; an IST
// calendar day maps to the UTC range [day 00:00+05:30 .. day 23:59:59+05:30].
function getISTDateRange(from: string, to: string): { startDate: string; endDate: string } {
  return {
    startDate: new Date(`${from}T00:00:00+05:30`).toISOString(),
    endDate: new Date(`${to}T23:59:59.999+05:30`).toISOString(),
  };
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

// Current IST calendar landmarks, derived without a timezone library by
// shifting the epoch into IST and reading the UTC fields of the shifted date.
function istLandmarks(): { today: string; weekStart: string; monthStart: string } {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  const d = ist.getUTCDate();
  const dow = ist.getUTCDay(); // 0 = Sunday

  const today = `${y}-${pad(m + 1)}-${pad(d)}`;
  const monthStart = `${y}-${pad(m + 1)}-01`;

  // Monday as start of week
  const mondayOffset = d - dow + (dow === 0 ? -6 : 1);
  const monday = new Date(Date.UTC(y, m, mondayOffset));
  const weekStart = monday.toISOString().split('T')[0];

  return { today, weekStart, monthStart };
}

function istDateNDaysAgo(days: number): string {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000 - days * 24 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}

// Ensure sales_transactions exists so a freshly-provisioned tenant returns
// zeros instead of erroring. Mirrors the schema used by the sync endpoint.
async function ensureSalesTable(db: D1Database): Promise<void> {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS sales_transactions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      invoice_number TEXT NOT NULL,
      order_number TEXT,
      order_type TEXT NOT NULL,
      table_number INTEGER,
      source TEXT NOT NULL DEFAULT 'pos',
      subtotal REAL NOT NULL,
      service_charge REAL DEFAULT 0,
      cgst REAL DEFAULT 0,
      sgst REAL DEFAULT 0,
      discount REAL DEFAULT 0,
      round_off REAL DEFAULT 0,
      grand_total REAL NOT NULL,
      payment_method TEXT NOT NULL,
      payment_status TEXT NOT NULL DEFAULT 'completed',
      items_json TEXT NOT NULL,
      cashier_name TEXT,
      staff_id TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      synced_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
}

interface PeriodTotals {
  revenue: number;
  orders: number;
}

// Web / QR / online customer orders are not in sales_transactions or
// aggregator_orders — they live ONLY in the `orders` table. Guest QR orders
// carry source 'qr_code' (guestOrderApi), website orders 'web', with 'online'
// kept as a defensive alias. POS rows in this table use source 'pos' and are
// counted from sales_transactions instead, so they're excluded here.
const WEB_SOURCES = "('web', 'qr_code', 'online')";

// Combined POS + web + aggregator revenue & order count for a UTC time window.
// The three channels are partitioned across distinct tables so there is no
// double-counting (POS rows also exist in `orders` but are read from
// sales_transactions only):
//   POS        -> sales_transactions (source = 'pos'), by completed_at
//   Web/QR     -> orders (source in WEB_SOURCES, paid/confirmed only:
//                 not cancelled/rejected/pending — avoids unpaid online carts), by created_at
//   Aggregator -> aggregator_orders (not cancelled/rejected), by created_at
async function periodTotals(db: D1Database, tenantId: string, startDate: string, endDate: string): Promise<PeriodTotals> {
  let revenue = 0;
  let orders = 0;

  const pos = await db.prepare(`
    SELECT COALESCE(SUM(grand_total), 0) as revenue, COUNT(*) as orders
    FROM sales_transactions
    WHERE tenant_id = ? AND source = 'pos' AND completed_at >= ? AND completed_at <= ?
  `).bind(tenantId, startDate, endDate).first();
  revenue += (pos?.revenue as number) || 0;
  orders += (pos?.orders as number) || 0;

  try {
    const web = await db.prepare(`
      SELECT COALESCE(SUM(total), 0) as revenue, COUNT(*) as orders
      FROM orders
      WHERE tenant_id = ? AND source IN ${WEB_SOURCES}
        AND status NOT IN ('cancelled', 'rejected', 'pending')
        AND created_at >= ? AND created_at <= ?
    `).bind(tenantId, startDate, endDate).first();
    revenue += (web?.revenue as number) || 0;
    orders += (web?.orders as number) || 0;
  } catch {
    // orders table may not exist yet for this tenant
  }

  try {
    const agg = await db.prepare(`
      SELECT COALESCE(SUM(total), 0) as revenue, COUNT(*) as orders
      FROM aggregator_orders
      WHERE tenant_id = ? AND created_at >= ? AND created_at <= ?
        AND status NOT IN ('cancelled', 'rejected')
    `).bind(tenantId, startDate, endDate).first();
    revenue += (agg?.revenue as number) || 0;
    orders += (agg?.orders as number) || 0;
  } catch {
    // aggregator_orders may not exist yet for this tenant
  }

  return { revenue, orders };
}

function withAvg(t: PeriodTotals) {
  return {
    revenue: t.revenue,
    orders: t.orders,
    averageOrderValue: t.orders > 0 ? t.revenue / t.orders : 0,
  };
}

export async function handleAnalyticsOverview(
  request: Request,
  env: Env,
  tenantId: string
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '30')));

    await ensureSalesTable(env.DB);

    const { today, weekStart, monthStart } = istLandmarks();
    const todayRange = getISTDateRange(today, today);
    const weekRange = getISTDateRange(weekStart, today);
    const monthRange = getISTDateRange(monthStart, today);

    // ---- Sales metrics (today / week / month) ----
    const [todayTotals, weekTotals, monthTotals] = await Promise.all([
      periodTotals(env.DB, tenantId, todayRange.startDate, todayRange.endDate),
      periodTotals(env.DB, tenantId, weekRange.startDate, weekRange.endDate),
      periodTotals(env.DB, tenantId, monthRange.startDate, monthRange.endDate),
    ]);

    const salesMetrics = {
      today: withAvg(todayTotals),
      week: withAvg(weekTotals),
      month: withAvg(monthTotals),
    };

    // ---- Order metrics across all channels (POS + web + aggregator) ----
    // Each source is read in its own try-block so a missing table for one
    // channel doesn't zero out the others.
    let pending = 0;
    let inProgress = 0;
    let completed = 0;
    let cancelled = 0;

    // Fold a lifecycle status into the four reporting buckets.
    const foldStatus = (status: string, count: number) => {
      switch (status) {
        case 'pending':
          pending += count;
          break;
        case 'confirmed':
        case 'preparing':
        case 'ready':
        case 'out_for_delivery':
          inProgress += count;
          break;
        case 'delivered':
        case 'completed':
          completed += count;
          break;
        case 'cancelled':
        case 'rejected':
          cancelled += count;
          break;
      }
    };

    // POS: every sales_transactions row is a completed sale.
    try {
      const posCountRow = await env.DB.prepare(`
        SELECT COUNT(*) as count FROM sales_transactions WHERE tenant_id = ? AND source = 'pos'
      `).bind(tenantId).first();
      completed += (posCountRow?.count as number) || 0;
    } catch {
      // sales_transactions ensured above; ignore
    }

    // Web/online: lifecycle statuses from the orders table.
    try {
      const webStatusRows = await env.DB.prepare(`
        SELECT status, COUNT(*) as count
        FROM orders
        WHERE tenant_id = ? AND source IN ${WEB_SOURCES}
        GROUP BY status
      `).bind(tenantId).all();
      for (const row of webStatusRows.results || []) {
        foldStatus(row.status as string, row.count as number);
      }
    } catch {
      // orders table missing
    }

    // Aggregator: lifecycle statuses from aggregator_orders.
    try {
      const aggStatusRows = await env.DB.prepare(`
        SELECT status, COUNT(*) as count
        FROM aggregator_orders
        WHERE tenant_id = ?
        GROUP BY status
      `).bind(tenantId).all();
      for (const row of aggStatusRows.results || []) {
        foldStatus(row.status as string, row.count as number);
      }
    } catch {
      // aggregator_orders missing
    }

    const totalOrders = pending + inProgress + completed + cancelled;
    const completionRate = totalOrders - cancelled > 0 ? (completed / (totalOrders - cancelled)) * 100 : 0;
    const orderMetrics = {
      total: totalOrders,
      pending,
      inProgress,
      completed,
      cancelled,
      completionRate: Math.round(completionRate * 10) / 10,
    };

    // ---- Performance metrics (aggregator prep-time based) ----
    let performanceMetrics = {
      averagePrepTime: 0,
      orderAccuracy: 98.0, // placeholder until remake/rejection tracking exists
      onTimeDelivery: 100,
      customerSatisfaction: 4.5, // placeholder until rating tracking exists
    };
    try {
      const perfRow = await env.DB.prepare(`
        SELECT
          AVG((julianday(ready_at) - julianday(accepted_at)) * 24 * 60) as avg_prep,
          SUM(CASE WHEN (julianday(ready_at) - julianday(accepted_at)) * 24 * 60 <= 30 THEN 1 ELSE 0 END) as on_time,
          COUNT(*) as total
        FROM aggregator_orders
        WHERE tenant_id = ? AND accepted_at IS NOT NULL AND ready_at IS NOT NULL
          AND created_at >= ?
      `).bind(tenantId, monthRange.startDate).first();

      const avgPrep = (perfRow?.avg_prep as number) || 0;
      const onTime = (perfRow?.on_time as number) || 0;
      const totalPerf = (perfRow?.total as number) || 0;
      performanceMetrics.averagePrepTime = Math.round(avgPrep * 10) / 10;
      performanceMetrics.onTimeDelivery = totalPerf > 0 ? Math.round((onTime / totalPerf) * 1000) / 10 : 100;
    } catch {
      // leave defaults
    }

    // ---- Popular items (POS + web + aggregator, month-to-date) ----
    const itemMap = new Map<string, { quantity: number; revenue: number }>();
    const addItem = (name: string, quantity: number, revenue: number) => {
      const key = name || 'Unknown Item';
      const existing = itemMap.get(key) || { quantity: 0, revenue: 0 };
      itemMap.set(key, {
        quantity: existing.quantity + quantity,
        revenue: existing.revenue + revenue,
      });
    };
    // POS and aggregator store line items as JSON; web orders use the relational
    // order_items table.
    const accumulateItems = (itemsJson: string) => {
      try {
        const items = JSON.parse(itemsJson || '[]');
        for (const item of items) {
          const quantity = item.quantity || 1;
          const revenue = item.total ?? item.subtotal ?? (item.price || 0) * quantity;
          addItem(item.name, quantity, revenue);
        }
      } catch {
        // skip malformed JSON
      }
    };

    const posItems = await env.DB.prepare(`
      SELECT items_json FROM sales_transactions
      WHERE tenant_id = ? AND source = 'pos' AND completed_at >= ? AND completed_at <= ?
    `).bind(tenantId, monthRange.startDate, monthRange.endDate).all();
    for (const row of posItems.results || []) accumulateItems(row.items_json as string);

    try {
      const aggItems = await env.DB.prepare(`
        SELECT items_json FROM aggregator_orders
        WHERE tenant_id = ? AND created_at >= ? AND created_at <= ? AND status NOT IN ('cancelled', 'rejected')
      `).bind(tenantId, monthRange.startDate, monthRange.endDate).all();
      for (const row of aggItems.results || []) accumulateItems(row.items_json as string);
    } catch {
      // aggregator_orders missing
    }

    try {
      const webItems = await env.DB.prepare(`
        SELECT oi.name as name, COALESCE(SUM(oi.quantity), 0) as quantity, COALESCE(SUM(oi.item_total), 0) as revenue
        FROM order_items oi
        JOIN orders o ON oi.order_id = o.id
        WHERE o.tenant_id = ? AND o.source IN ${WEB_SOURCES}
          AND o.status NOT IN ('cancelled', 'rejected', 'pending')
          AND o.created_at >= ? AND o.created_at <= ?
        GROUP BY oi.name
      `).bind(tenantId, monthRange.startDate, monthRange.endDate).all();
      for (const row of webItems.results || []) {
        addItem(row.name as string, (row.quantity as number) || 0, (row.revenue as number) || 0);
      }
    } catch {
      // orders / order_items table missing
    }

    const popularItems = Array.from(itemMap.entries())
      .map(([name, data], index) => ({ id: `item-${index}`, name, quantity: data.quantity, revenue: data.revenue }))
      .sort((a, b) => b.quantity - a.quantity)
      .slice(0, 10);

    // ---- Aggregator performance (month-to-date) ----
    let aggregatorPerformance: Array<{ aggregator: string; orders: number; revenue: number; averageOrderValue: number; acceptanceRate: number }> = [];
    try {
      const aggRows = await env.DB.prepare(`
        SELECT
          aggregator,
          COUNT(*) as orders,
          COALESCE(SUM(total), 0) as revenue,
          SUM(CASE WHEN status NOT IN ('cancelled', 'pending', 'rejected') THEN 1 ELSE 0 END) as accepted,
          COUNT(*) as total
        FROM aggregator_orders
        WHERE tenant_id = ? AND created_at >= ?
        GROUP BY aggregator
      `).bind(tenantId, monthRange.startDate).all();

      aggregatorPerformance = (aggRows.results || [])
        .filter((row) => {
          const a = (row.aggregator as string)?.toLowerCase();
          return a === 'swiggy' || a === 'zomato';
        })
        .map((row) => {
          const orders = row.orders as number;
          const revenue = row.revenue as number;
          const total = row.total as number;
          const accepted = row.accepted as number;
          return {
            aggregator: (row.aggregator as string).toLowerCase(),
            orders,
            revenue,
            averageOrderValue: orders > 0 ? revenue / orders : 0,
            acceptanceRate: total > 0 ? (accepted / total) * 100 : 100,
          };
        });
    } catch {
      // aggregator_orders missing
    }

    // ---- Daily sales (last N IST days, POS + web + aggregator combined) ----
    const dailyStart = getISTDateRange(istDateNDaysAgo(days - 1), today).startDate;
    const dailyMap = new Map<string, { revenue: number; orders: number }>();
    const addDaily = (date: string, revenue: number, orders: number) => {
      const existing = dailyMap.get(date) || { revenue: 0, orders: 0 };
      dailyMap.set(date, { revenue: existing.revenue + revenue, orders: existing.orders + orders });
    };

    const posDaily = await env.DB.prepare(`
      SELECT DATE(datetime(completed_at, '+5 hours', '30 minutes')) as date,
             COALESCE(SUM(grand_total), 0) as revenue, COUNT(*) as orders
      FROM sales_transactions
      WHERE tenant_id = ? AND source = 'pos' AND completed_at >= ?
      GROUP BY date
    `).bind(tenantId, dailyStart).all();
    for (const row of posDaily.results || []) {
      addDaily(row.date as string, (row.revenue as number) || 0, (row.orders as number) || 0);
    }

    try {
      const webDaily = await env.DB.prepare(`
        SELECT DATE(datetime(created_at, '+5 hours', '30 minutes')) as date,
               COALESCE(SUM(total), 0) as revenue, COUNT(*) as orders
        FROM orders
        WHERE tenant_id = ? AND source IN ${WEB_SOURCES}
          AND status NOT IN ('cancelled', 'rejected', 'pending') AND created_at >= ?
        GROUP BY date
      `).bind(tenantId, dailyStart).all();
      for (const row of webDaily.results || []) {
        addDaily(row.date as string, (row.revenue as number) || 0, (row.orders as number) || 0);
      }
    } catch {
      // orders table missing
    }

    try {
      const aggDaily = await env.DB.prepare(`
        SELECT DATE(datetime(created_at, '+5 hours', '30 minutes')) as date,
               COALESCE(SUM(total), 0) as revenue, COUNT(*) as orders
        FROM aggregator_orders
        WHERE tenant_id = ? AND created_at >= ? AND status NOT IN ('cancelled', 'rejected')
        GROUP BY date
      `).bind(tenantId, dailyStart).all();
      for (const row of aggDaily.results || []) {
        addDaily(row.date as string, (row.revenue as number) || 0, (row.orders as number) || 0);
      }
    } catch {
      // aggregator_orders missing
    }

    const dailySales: Array<{ date: string; revenue: number; orders: number }> = [];
    for (let i = days - 1; i >= 0; i--) {
      const dateStr = istDateNDaysAgo(i);
      const data = dailyMap.get(dateStr) || { revenue: 0, orders: 0 };
      dailySales.push({ date: dateStr, revenue: data.revenue, orders: data.orders });
    }

    return Response.json({
      success: true,
      salesMetrics,
      orderMetrics,
      performanceMetrics,
      popularItems,
      aggregatorPerformance,
      dailySales,
    }, { headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
  } catch (error: any) {
    console.error('[Analytics] Overview error:', error);
    return Response.json({
      success: false,
      error: error.message || 'Failed to get analytics overview',
    }, { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
  }
}
