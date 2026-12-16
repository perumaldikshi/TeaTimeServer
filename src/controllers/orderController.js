const db = require('../config/db');

// Get current time in minutes in the target local timezone
const getLocalTimeVal = () => {
  const tz = process.env.APP_TIMEZONE || process.env.TZ || 'Asia/Kolkata';
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  });
  const parts = formatter.formatToParts(new Date());
  const hour = parseInt(parts.find(p => p.type === 'hour').value, 10) % 24;
  const minute = parseInt(parts.find(p => p.type === 'minute').value, 10);
  return hour * 60 + minute;
};

// Helper function to check if ordering is open.
// Logic:
//   manual_override = 'open'   → Admin force-opened (always open regardless of time)
//   manual_override = 'closed' → Admin force-closed (always closed regardless of time)
//   absent / other             → Auto: determined purely by configured time window
const isOrderingOpen = async () => {
  try {
    const settingsRes = await db.query('SELECT [key], value FROM settings');
    const settings = {};
    settingsRes.rows.forEach(r => {
      settings[r.key] = r.value;
    });

    const override = settings['manual_override'];

    // Admin force-open
    if (override === 'open') {
      return { open: true, message: 'Ordering is open (Admin Override)', override: 'open' };
    }

    // Admin force-close
    if (override === 'closed') {
      return { open: false, message: 'Ordering closed (Admin Override)', override: 'closed' };
    }

    // Auto: time-based check (no cron needed — checked on every request)
    const currentTimeVal = getLocalTimeVal();
    const [startH, startM] = (settings['tea_time_start'] || '16:30').split(':').map(Number);
    const [cutoffH, cutoffM] = (settings['cutoff_time'] || '17:10').split(':').map(Number);
    const startTimeVal = startH * 60 + startM;
    const cutoffTimeVal = cutoffH * 60 + cutoffM;

    if (currentTimeVal >= startTimeVal && currentTimeVal <= cutoffTimeVal) {
      return { open: true, message: 'Ordering is open', override: null };
    }

    return { open: false, message: 'Ordering Closed', override: null };
  } catch (err) {
    console.error('Error checking ordering window:', err);
    return { open: false, message: 'Error checking ordering window', override: null };
  }
};

// 1. Place order
exports.placeOrder = async (req, res, next) => {
  const { teaItemId, sugar_preference, cup_type } = req.body;
  const quantity = 1; // Enforce quantity to 1
  const userId = req.user.id;

  try {
    if (!teaItemId) {
      return res.status(400).json({ error: 'Valid teaItemId is required' });
    }

    // Check if ordering is open
    const status = await isOrderingOpen();
    if (!status.open) {
      return res.status(400).json({ error: status.message });
    }

    // Get item details for price calculation
    const itemRes = await db.query('SELECT name, price, is_available, item_type, COALESCE(category, \'common\') AS category FROM tea_items WHERE id = $1 AND (is_deleted = 0 OR is_deleted IS NULL)', [teaItemId]);
    if (itemRes.rows.length === 0) {
      return res.status(404).json({ error: 'Tea item not found' });
    }

    const item = itemRes.rows[0];
    if (!item.is_available) {
      return res.status(400).json({ error: `${item.name} is currently not available` });
    }
    if (item.category === 'colleague') {
      return res.status(400).json({ error: `${item.name} is a Colleague item. Please order it from the Colleagues page.` });
    }

    // Validate sugar_preference: required for drink items, must be null for snacks
    let finalSugarPref = null;
    if (item.item_type === 'drink') {
      if (!sugar_preference || !['with_sugar', 'without_sugar'].includes(sugar_preference)) {
        return res.status(400).json({ error: 'Sugar preference (with_sugar or without_sugar) is required for drink items' });
      }
      finalSugarPref = sugar_preference;
    }

    let finalCupType = null;
    if (cup_type) {
      if (!['paper', 'glass'].includes(cup_type)) {
        return res.status(400).json({ error: 'Cup preference must be either paper or glass' });
      }
      finalCupType = cup_type;
    }

    const amount = Number(item.price) * Number(quantity);

    // Check if the user has already ordered today (Employee can place only one order per day)
    // First, get standard date boundaries or use order_date DEFAULT CURRENT_DATE
    const today = new Date().toISOString().split('T')[0];
    const orderExist = await db.query(
      'SELECT id FROM tea_orders WHERE user_id = $1 AND order_date = $2 AND status = \'ordered\'',
      [userId, today]
    );

    if (orderExist.rows.length > 0) {
      return res.status(400).json({ error: 'You have already placed an order for today' });
    }

    // Create Order
    const insertRes = await db.query(
      'INSERT INTO tea_orders (user_id, tea_item_id, quantity, amount, status, sugar_preference, cup_type, order_date) OUTPUT inserted.* VALUES ($1, $2, $3, $4, \'ordered\', $5, $6, $7)',
      [userId, teaItemId, quantity, amount, finalSugarPref, finalCupType, today]
    );

    res.status(201).json({
      message: 'Order placed successfully',
      order: insertRes.rows[0],
      itemName: item.name
    });
  } catch (error) {
    next(error);
  }
};

// 2. Cancel order
exports.cancelOrder = async (req, res, next) => {
  const orderId = req.params.id;
  const userId = req.user.id;
  const userRole = req.user.role;

  try {
    // Check if ordering is open (cancellations also follow cutoff times unless admin)
    if (userRole !== 'admin') {
      const status = await isOrderingOpen();
      if (!status.open) {
        return res.status(400).json({ error: 'Ordering is closed. Cannot cancel order after cutoff time.' });
      }
    }

    // Find the order
    const orderRes = await db.query('SELECT * FROM tea_orders WHERE id = $1', [orderId]);
    if (orderRes.rows.length === 0) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const order = orderRes.rows[0];

    // Restrict cancellation to the owner, unless admin
    if (userRole !== 'admin' && order.user_id !== userId) {
      return res.status(403).json({ error: 'Unauthorized to cancel this order' });
    }

    if (order.status === 'cancelled') {
      return res.status(400).json({ error: 'Order is already cancelled' });
    }

    // Cancel Order
    const updateRes = await db.query(
      'UPDATE tea_orders SET status = \'cancelled\' OUTPUT inserted.* WHERE id = $1',
      [orderId]
    );

    res.json({
      message: 'Order cancelled successfully',
      order: updateRes.rows[0]
    });
  } catch (error) {
    next(error);
  }
};

// 3. Get Order History (with Pagination and Filters)
exports.getOrderHistory = async (req, res, next) => {
  const userId = req.user.id;
  const userRole = req.user.role;
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const offset = (page - 1) * limit;

  // Filters
  const { startDate, endDate, status, teaItemId, search } = req.query;

  try {
    let queryParams = [];
    let countQuery = `
      SELECT COUNT(o.id) AS count
      FROM tea_orders o
      JOIN users u ON o.user_id = u.id
      JOIN tea_items t ON o.tea_item_id = t.id
      WHERE 1=1
    `;
    let selectQuery = `
      SELECT o.id, o.quantity, o.amount, o.status, o.order_date, o.created_at,
             o.sugar_preference, o.cup_type,
             u.name as employee_name, u.employee_id, u.department,
             t.name as tea_name, t.price as unit_price, t.item_type
      FROM tea_orders o
      JOIN users u ON o.user_id = u.id
      JOIN tea_items t ON o.tea_item_id = t.id
      WHERE 1=1
    `;

    // Filter by role: Employees only see their own history
    if (userRole === 'employee') {
      queryParams.push(userId);
      countQuery += ` AND o.user_id = $${queryParams.length}`;
      selectQuery += ` AND o.user_id = $${queryParams.length}`;
    }

    if (status) {
      queryParams.push(status);
      countQuery += ` AND o.status = $${queryParams.length}`;
      selectQuery += ` AND o.status = $${queryParams.length}`;
    }

    if (teaItemId) {
      queryParams.push(teaItemId);
      countQuery += ` AND o.tea_item_id = $${queryParams.length}`;
      selectQuery += ` AND o.tea_item_id = $${queryParams.length}`;
    }

    if (startDate) {
      queryParams.push(startDate);
      countQuery += ` AND o.order_date >= $${queryParams.length}`;
      selectQuery += ` AND o.order_date >= $${queryParams.length}`;
    }

    if (endDate) {
      queryParams.push(endDate);
      countQuery += ` AND o.order_date <= $${queryParams.length}`;
      selectQuery += ` AND o.order_date <= $${queryParams.length}`;
    }

    if (search && userRole === 'admin') {
      queryParams.push(`%${search}%`);
      countQuery += ` AND (u.name LIKE $${queryParams.length} OR u.employee_id LIKE $${queryParams.length} OR u.department LIKE $${queryParams.length})`;
      selectQuery += ` AND (u.name LIKE $${queryParams.length} OR u.employee_id LIKE $${queryParams.length} OR u.department LIKE $${queryParams.length})`;
    }

    // Count query execution
    const countRes = await db.query(countQuery, queryParams);
    const totalOrders = parseInt(countRes.rows[0].count);
    const totalPages = Math.ceil(totalOrders / limit);

    // Add ordering and pagination limits to select
    selectQuery += ` ORDER BY o.created_at DESC OFFSET $${queryParams.length + 2} ROWS FETCH NEXT $${queryParams.length + 1} ROWS ONLY`;
    queryParams.push(limit, offset);

    const ordersRes = await db.query(selectQuery, queryParams);

    res.json({
      orders: ordersRes.rows,
      pagination: {
        totalOrders,
        totalPages,
        currentPage: page,
        limit
      }
    });
  } catch (error) {
    next(error);
  }
};

// 4. Get Today's Orders (For current day)
exports.getTodayOrders = async (req, res, next) => {
  const userId = req.user.id;
  const userRole = req.user.role;
  const today = new Date().toISOString().split('T')[0];

  try {
    let ordersList = [];

    // Query standard individual orders from tea_orders
    if (userRole === 'admin' || Boolean(req.user?.can_view_all_orders)) {
      const result = await db.query(`
        SELECT o.id, o.quantity, o.amount, o.status, o.created_at, o.sugar_preference, o.cup_type,
               u.name as employee_name, u.department,
               t.name as tea_name, t.price as unit_price, t.item_type,
               COALESCE(t.category, 'common') as category
        FROM tea_orders o
        JOIN users u ON o.user_id = u.id
        JOIN tea_items t ON o.tea_item_id = t.id
        WHERE o.order_date = $1
        ORDER BY o.created_at DESC
      `, [today]);
      ordersList = result.rows;
    } else {
      const result = await db.query(`
        SELECT o.id, o.quantity, o.amount, o.status, o.created_at, o.sugar_preference, o.cup_type,
               t.name as tea_name, t.price as unit_price, t.item_type,
               COALESCE(t.category, 'common') as category
        FROM tea_orders o
        JOIN tea_items t ON o.tea_item_id = t.id
        WHERE o.user_id = $1 AND o.order_date = $2
        ORDER BY o.created_at DESC
      `, [userId, today]);
      ordersList = result.rows;
    }

    // Query shared snack orders for today
    let snackQuery = `
      SELECT s.id, s.tea_item_id, s.primary_user_id, s.shared_user_id,
             s.total_quantity, s.amount, s.status, s.created_at,
             t.name AS snack_name, t.price AS unit_price, t.item_type,
             COALESCE(t.category, 'colleague') as category,
             u1.name AS primary_user_name, u1.department AS primary_user_department,
             u2.name AS shared_user_name, u2.department AS shared_user_department
      FROM shared_snack_orders s
      JOIN tea_items t ON s.tea_item_id = t.id
      JOIN users u1 ON s.primary_user_id = u1.id
      LEFT JOIN users u2 ON s.shared_user_id = u2.id
      WHERE s.order_date = $1 AND s.status = 'ordered'
    `;
    const snackParams = [today];

    if (userRole !== 'admin' && !Boolean(req.user?.can_view_all_orders)) {
      snackParams.push(userId);
      snackQuery += ` AND (s.primary_user_id = $2 OR s.shared_user_id = $2)`;
    }

    const snacksRes = await db.query(snackQuery, snackParams);

    snacksRes.rows.forEach(s => {
      ordersList.push({
        id: `snack_${s.id}`,
        shared_snack_id: s.id,
        user_id: s.primary_user_id,
        employee_name: s.shared_user_name ? `${s.primary_user_name} & ${s.shared_user_name} (Shared)` : `${s.primary_user_name} (Self)`,
        department: s.primary_user_department,
        tea_name: s.snack_name,
        quantity: s.total_quantity, // 3
        amount: s.amount,
        status: s.status,
        sugar_preference: null,
        cup_type: null,
        item_type: 'snack',
        category: 'colleague',
        is_colleague_item: true,
        is_shared: true,
        primary_user_name: s.primary_user_name,
        shared_user_name: s.shared_user_name,
        shared_breakdown: `${s.primary_user_name} & ${s.shared_user_name} (${s.total_quantity} Qty)`,
        created_at: s.created_at
      });
    });

    res.json({
      date: today,
      orders: ordersList
    });
  } catch (error) {
    next(error);
  }
};

// 5. Load Dashboard Analytics & Live Data
exports.getDashboard = async (req, res, next) => {
  const userId = req.user.id;
  const userRole = req.user.role;
  const today = new Date().toISOString().split('T')[0];

  try {
    const windowStatus = await isOrderingOpen();
    const settingsRes = await db.query('SELECT [key], value FROM settings');
    const settings = {};
    settingsRes.rows.forEach(r => {
      settings[r.key] = r.value;
    });

    const activeTeaItems = await db.query("SELECT id, name, price, item_type, COALESCE(category, 'common') AS category FROM tea_items WHERE is_available = 1 AND (is_deleted = 0 OR is_deleted IS NULL)");

    if (userRole === 'admin') {
      // Admin Dashboard Details: Today's Orders item counts and total amount (including shared snacks)
      // Only include items that actually have orders placed today (total_qty > 0)
      const statsRes = await db.query(`
        SELECT t.name as tea_name, 
               CAST(SUM(combined.quantity) AS INT) as total_qty,
               CAST(SUM(combined.amount) AS FLOAT) as total_amt
        FROM (
          SELECT tea_item_id, quantity, amount FROM tea_orders WHERE order_date = $1 AND status = 'ordered'
          UNION ALL
          SELECT tea_item_id, total_quantity AS quantity, amount FROM shared_snack_orders WHERE order_date = $1 AND status = 'ordered'
        ) combined
        JOIN tea_items t ON t.id = combined.tea_item_id
        GROUP BY t.id, t.name
        HAVING SUM(combined.quantity) > 0
        ORDER BY total_qty DESC
      `, [today]);

      // Calculate total overall amount
      let grandTotal = 0;
      statsRes.rows.forEach(row => {
        grandTotal += row.total_amt;
      });

      // Get total employee count
      const empCountRes = await db.query('SELECT COUNT(*) FROM users WHERE role = \'employee\' AND is_active = 1');

      res.json({
        role: 'admin',
        orderingWindow: {
          isOpen: windowStatus.open,
          message: windowStatus.message,
          override: windowStatus.override,
          teaTimeStart: settings['tea_time_start'],
          cutoffTime: settings['cutoff_time']
        },
        teaItems: activeTeaItems.rows,
        todayStats: statsRes.rows,
        grandTotalAmount: grandTotal,
        activeEmployeeCount: parseInt(empCountRes.rows[0].count)
      });
    } else {
      // Employee Dashboard Details: Today's order, shared snack, and monthly summary
      const todayOrderRes = await db.query(`
        SELECT o.id, o.quantity, o.amount, o.status, t.name as tea_name, o.sugar_preference, o.cup_type, o.created_at
        FROM tea_orders o
        JOIN tea_items t ON o.tea_item_id = t.id
        WHERE o.user_id = $1 AND o.order_date = $2
        ORDER BY o.created_at DESC OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY
      `, [userId, today]);

      // Shared snack for today if this employee is initiator or recipient
      const todaySharedSnackRes = await db.query(`
        SELECT s.id, s.tea_item_id, s.primary_user_id, s.shared_user_id,
               s.primary_quantity, s.shared_quantity, s.additional_quantity,
               s.total_quantity, s.unit_price, s.amount, s.status, s.created_at,
               t.name AS snack_name,
               u1.name AS primary_user_name,
               u2.name AS shared_user_name
        FROM shared_snack_orders s
        JOIN tea_items t ON s.tea_item_id = t.id
        JOIN users u1 ON s.primary_user_id = u1.id
        JOIN users u2 ON s.shared_user_id = u2.id
        WHERE (s.primary_user_id = $1 OR s.shared_user_id = $1)
          AND s.order_date = $2
          AND s.status = 'ordered'
      `, [userId, today]);

      // Monthly spent details
      const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().split('T')[0];
      const monthlyRes = await db.query(`
        SELECT CAST(COALESCE(COUNT(id), 0) AS INT) as total_orders,
               CAST(COALESCE(SUM(amount), 0) AS FLOAT) as total_amount
        FROM tea_orders
        WHERE user_id = $1 AND order_date >= $2 AND status = 'ordered'
      `, [userId, startOfMonth]);

      // If this employee has volunteer access to view everyone's orders
      let todayAllOrders = null;
      let todayBeverageCounts = null;
      if (Boolean(req.user?.can_view_all_orders)) {
        const allOrdersRes = await db.query(`
          SELECT o.id, o.quantity, o.amount, o.status, o.created_at, o.sugar_preference, o.cup_type,
                 u.name as employee_name, u.department,
                 t.name as tea_name, t.price as unit_price, t.item_type
          FROM tea_orders o
          JOIN users u ON o.user_id = u.id
          JOIN tea_items t ON o.tea_item_id = t.id
          WHERE o.order_date = $1 AND o.status = 'ordered'
          ORDER BY o.created_at DESC
        `, [today]);
        todayAllOrders = allOrdersRes.rows;

        // Also append shared snacks to todayAllOrders for volunteer view
        const allSharedSnacksRes = await db.query(`
          SELECT s.id, s.total_quantity AS quantity, s.amount, s.status, s.created_at,
                 CASE 
                   WHEN s.shared_user_id IS NULL THEN u1.name + ' (Self)'
                   ELSE u1.name + ' & ' + COALESCE(u2.name, '') + ' (Shared)'
                 END AS employee_name,
                 u1.department,
                 t.name AS tea_name, s.unit_price, t.item_type
          FROM shared_snack_orders s
          JOIN tea_items t ON s.tea_item_id = t.id
          JOIN users u1 ON s.primary_user_id = u1.id
          LEFT JOIN users u2 ON s.shared_user_id = u2.id
          WHERE s.order_date = $1 AND s.status = 'ordered'
        `, [today]);

        todayAllOrders = [...todayAllOrders, ...allSharedSnacksRes.rows];

        const countsRes = await db.query(`
          SELECT t.name as tea_name, 
                 CAST(SUM(combined.quantity) AS INT) as total_qty,
                 CAST(SUM(combined.amount) AS FLOAT) as total_amt
          FROM (
            SELECT tea_item_id, quantity, amount FROM tea_orders WHERE order_date = $1 AND status = 'ordered'
            UNION ALL
            SELECT tea_item_id, total_quantity AS quantity, amount FROM shared_snack_orders WHERE order_date = $1 AND status = 'ordered'
          ) combined
          JOIN tea_items t ON t.id = combined.tea_item_id
          GROUP BY t.id, t.name
          HAVING SUM(combined.quantity) > 0
          ORDER BY total_qty DESC
        `, [today]);
        todayBeverageCounts = countsRes.rows;
      }

      res.json({
        role: 'employee',
        can_view_all_orders: Boolean(req.user?.can_view_all_orders),
        can_select_cup_type: Boolean(req.user?.can_select_cup_type),
        orderingWindow: {
          isOpen: windowStatus.open,
          message: windowStatus.message,
          override: windowStatus.override,
          teaTimeStart: settings['tea_time_start'],
          cutoffTime: settings['cutoff_time']
        },
        teaItems: activeTeaItems.rows,
        todayOrder: todayOrderRes.rows.length > 0 ? todayOrderRes.rows[0] : null,
        todaySharedSnack: todaySharedSnackRes.rows.length > 0 ? todaySharedSnackRes.rows[0] : null,
        todayAllOrders,
        todayBeverageCounts,
        monthlyStats: {
          totalOrders: monthlyRes.rows[0].total_orders,
          totalAmount: monthlyRes.rows[0].total_amount
        }
      });
    }
  } catch (error) {
    next(error);
  }
};

// 6. Update today's order (PUT /order)
exports.updateTodayOrder = async (req, res, next) => {
  const userId = req.user.id;
  const { teaItemId, status, sugar_preference, cup_type } = req.body;
  const quantity = 1; // Enforce quantity to 1
  const today = new Date().toISOString().split('T')[0];

  try {
    // Check if ordering is open
    const statusCheck = await isOrderingOpen();
    if (!statusCheck.open) {
      return res.status(400).json({ error: statusCheck.message });
    }

    // Find today's order
    const orderRes = await db.query(
      'SELECT * FROM tea_orders WHERE user_id = $1 AND order_date = $2 AND status = \'ordered\'',
      [userId, today]
    );

    if (orderRes.rows.length === 0) {
      return res.status(404).json({ error: 'No active order found for today to update' });
    }

    const order = orderRes.rows[0];

    if (status === 'cancelled') {
      const updateRes = await db.query(
        'UPDATE tea_orders SET status = \'cancelled\' OUTPUT inserted.* WHERE id = $1',
        [order.id]
      );
      return res.json({ message: 'Order cancelled successfully', order: updateRes.rows[0] });
    }

    // Otherwise, we are updating quantity or teaItem
    const finalTeaItemId = teaItemId !== undefined ? teaItemId : order.tea_item_id;
    const finalQuantity = 1; // Enforce quantity to 1

    // Get item price and type
    const itemRes = await db.query('SELECT name, price, is_available, item_type FROM tea_items WHERE id = $1', [finalTeaItemId]);
    if (itemRes.rows.length === 0) {
      return res.status(404).json({ error: 'Tea item not found' });
    }
    const item = itemRes.rows[0];
    if (!item.is_available) {
      return res.status(400).json({ error: `${item.name} is currently not available` });
    }

    // Validate sugar_preference for drink items
    let finalSugarPref = order.sugar_preference;
    if (item.item_type === 'drink') {
      const newSugarPref = sugar_preference !== undefined ? sugar_preference : order.sugar_preference;
      if (!newSugarPref || !['with_sugar', 'without_sugar'].includes(newSugarPref)) {
        return res.status(400).json({ error: 'Sugar preference (with_sugar or without_sugar) is required for drink items' });
      }
      finalSugarPref = newSugarPref;
    } else {
      finalSugarPref = null;
    }

    let finalCupType = order.cup_type;
    if (cup_type !== undefined) {
      if (cup_type && !['paper', 'glass'].includes(cup_type)) {
        return res.status(400).json({ error: 'Cup preference must be either paper or glass' });
      }
      finalCupType = cup_type;
    }

    const finalAmount = Number(item.price) * Number(finalQuantity);

    const updateRes = await db.query(
      'UPDATE tea_orders SET tea_item_id = $1, quantity = $2, amount = $3, sugar_preference = $4, cup_type = $5 OUTPUT inserted.* WHERE id = $6',
      [finalTeaItemId, finalQuantity, finalAmount, finalSugarPref, finalCupType, order.id]
    );

    res.json({
      message: 'Order updated successfully',
      order: updateRes.rows[0],
      itemName: item.name
    });
  } catch (error) {
    next(error);
  }
};

// 7. Delete an order record (Admin Only)
exports.deleteOrder = async (req, res, next) => {
  const orderId = req.params.id;
  try {
    if (orderId && orderId.toString().startsWith('snack_')) {
      const realId = orderId.toString().replace('snack_', '');
      const result = await db.query('DELETE FROM shared_snack_orders OUTPUT deleted.* WHERE id = $1', [realId]);
      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Shared snack order not found' });
      }
      return res.json({
        message: 'Shared snack order record deleted successfully',
        order: result.rows[0]
      });
    }

    const result = await db.query('DELETE FROM tea_orders OUTPUT deleted.* WHERE id = $1', [orderId]);
    if (result.rows.length > 0) {
      return res.json({
        message: 'Order record deleted successfully',
        order: result.rows[0]
      });
    }

    // Fallback: If not found in tea_orders, check shared_snack_orders by ID
    const sharedResult = await db.query('DELETE FROM shared_snack_orders OUTPUT deleted.* WHERE id = $1', [orderId]);
    if (sharedResult.rows.length > 0) {
      return res.json({
        message: 'Shared snack order record deleted successfully',
        order: sharedResult.rows[0]
      });
    }

    return res.status(404).json({ error: 'Order not found' });
  } catch (error) {
    next(error);
  }
};

