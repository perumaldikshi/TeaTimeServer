const db = require('../config/db');
const jwt = require('jsonwebtoken');
const auditService = require('../services/auditService');
require('dotenv').config();

const JWT_SECRET = process.env.JWT_SECRET || 'default_jwt_secret_key_antigravity';
const rawExpiresIn = process.env.JWT_EXPIRES_IN || '7d';
const JWT_EXPIRES_IN = /^\d+$/.test(rawExpiresIn) ? parseInt(rawExpiresIn, 10) : rawExpiresIn;

exports.register = async (req, res, next) => {
  const { employee_id, name, role, department } = req.body;
  try {
    if (!employee_id || !name || !role || !department) {
      return res.status(400).json({ error: 'All fields are required' });
    }

    const trimmedEmployeeId = employee_id.trim().toUpperCase();

    if (role !== 'admin' && role !== 'employee') {
      return res.status(400).json({ error: 'Invalid role' });
    }

    // Check if user already exists
    const userExist = await db.query('SELECT id FROM users WHERE employee_id = $1', [trimmedEmployeeId]);
    if (userExist.rows.length > 0) {
      return res.status(400).json({ error: 'Employee ID already registered' });
    }

    // Insert user
    const result = await db.query(
      'INSERT INTO users (employee_id, name, role, department) OUTPUT inserted.id, inserted.employee_id, inserted.name, inserted.role, inserted.department, inserted.created_at VALUES ($1, $2, $3, $4)',
      [trimmedEmployeeId, name.trim(), role, department.trim()]
    );

    res.status(201).json({
      message: 'User registered successfully',
      user: {
        id: result.rows[0].id,
        employee_id: result.rows[0].employee_id,
        name: result.rows[0].name,
        role: result.rows[0].role,
        department: result.rows[0].department
      }
    });
  } catch (error) {
    next(error);
  }
};

exports.login = async (req, res, next) => {
  const { employee_id } = req.body;
  try {
    if (!employee_id || !employee_id.trim()) {
      return res.status(400).json({ error: 'Employee ID is required' });
    }

    const trimmedEmployeeId = employee_id.trim().toUpperCase();

    // Query user by Employee ID
    const result = await db.query('SELECT * FROM users WHERE employee_id = $1', [trimmedEmployeeId]);
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid Employee ID' });
    }

    const user = result.rows[0];

    if (!user.is_active) {
      return res.status(403).json({ error: 'Your account has been deactivated' });
    }

    if (user.role === 'admin') {
      await auditService.logAuditEvent({
        req,
        action: 'ADMIN_LOGIN_SUCCESS',
        targetUserId: user.id,
        targetUserName: user.name,
        targetUserEmail: user.employee_id,
        details: { note: 'Admin successfully logged in with Employee ID' }
      });
    }

    // Generate JWT
    const tokenPayload = {
      id: user.id,
      employee_id: user.employee_id,
      name: user.name,
      role: user.role,
      department: user.department,
      token_version: user.token_version || 1,
      can_view_all_orders: Boolean(user.can_view_all_orders),
      can_select_cup_type: Boolean(user.can_select_cup_type)
    };
    const token = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });

    res.json({
      token,
      user: {
        id: user.id,
        employee_id: user.employee_id,
        name: user.name,
        role: user.role,
        department: user.department,
        can_select_cup_type: Boolean(user.can_select_cup_type),
        can_view_all_orders: Boolean(user.can_view_all_orders)
      }
    });
  } catch (error) {
    next(error);
  }
};

exports.updateFcmToken = async (req, res, next) => {
  const { fcmToken } = req.body;
  const userId = req.user.id;
  try {
    if (!fcmToken) {
      return res.status(400).json({ error: 'fcmToken is required' });
    }
    await db.query('UPDATE users SET fcm_token = $1 WHERE id = $2', [fcmToken, userId]);
    res.json({ message: 'FCM Token updated successfully' });
  } catch (error) {
    next(error);
  }
};

exports.logoutAll = async (req, res, next) => {
  const userId = req.user.id;
  try {
    await db.query('UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = $1', [userId]);
    res.json({ message: 'Logged out from all devices successfully' });
  } catch (error) {
    next(error);
  }
};
