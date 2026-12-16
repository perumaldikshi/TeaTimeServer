const db = require('../config/db');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const auditService = require('../services/auditService');
require('dotenv').config();

const JWT_SECRET = process.env.JWT_SECRET || 'default_jwt_secret_key_antigravity';
const rawExpiresIn = process.env.JWT_EXPIRES_IN || '7d';
const JWT_EXPIRES_IN = /^\d+$/.test(rawExpiresIn) ? parseInt(rawExpiresIn, 10) : rawExpiresIn;

exports.register = async (req, res, next) => {
  const { employee_id, email, password, name, role, department } = req.body;
  try {
    if (!name || !role || !department) {
      return res.status(400).json({ error: 'All fields are required' });
    }

    if (role !== 'admin' && role !== 'employee') {
      return res.status(400).json({ error: 'Invalid role' });
    }

    if (role === 'admin') {
      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required for admin' });
      }
      const trimmedEmail = email.trim().toLowerCase();
      const userExist = await db.query('SELECT id FROM users WHERE email = $1', [trimmedEmail]);
      if (userExist.rows.length > 0) {
        return res.status(400).json({ error: 'Email already registered' });
      }
      const passwordHash = await bcrypt.hash(password, 10);
      const result = await db.query(
        'INSERT INTO users (email, password_hash, name, role, department) OUTPUT inserted.id, inserted.email, inserted.name, inserted.role, inserted.department, inserted.created_at VALUES ($1, $2, $3, $4, $5)',
        [trimmedEmail, passwordHash, name.trim(), role, department.trim()]
      );
      return res.status(201).json({
        message: 'User registered successfully',
        user: result.rows[0]
      });
    }

    if (!employee_id) {
      return res.status(400).json({ error: 'Employee ID is required' });
    }

    const trimmedEmployeeId = employee_id.trim().toUpperCase();
    const userExist = await db.query('SELECT id FROM users WHERE employee_id = $1', [trimmedEmployeeId]);
    if (userExist.rows.length > 0) {
      return res.status(400).json({ error: 'Employee ID already registered' });
    }

    const result = await db.query(
      'INSERT INTO users (employee_id, name, role, department) OUTPUT inserted.id, inserted.employee_id, inserted.name, inserted.role, inserted.department, inserted.created_at VALUES ($1, $2, $3, $4)',
      [trimmedEmployeeId, name.trim(), role, department.trim()]
    );

    res.status(201).json({
      message: 'User registered successfully',
      user: result.rows[0]
    });
  } catch (error) {
    next(error);
  }
};

exports.login = async (req, res, next) => {
  const { employee_id, email, password } = req.body;
  try {
    let user = null;

    // Admin Login (Email + Password)
    if (email !== undefined || password !== undefined) {
      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required' });
      }

      const trimmedEmail = email.trim().toLowerCase();
      const result = await db.query('SELECT * FROM users WHERE email = $1', [trimmedEmail]);
      if (result.rows.length === 0) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      user = result.rows[0];
      if (!user.is_active) {
        return res.status(403).json({ error: 'Your account has been deactivated' });
      }

      if (!user.password_hash) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const isMatch = await bcrypt.compare(password, user.password_hash);
      if (!isMatch) {
        if (user.role === 'admin' || trimmedEmail.includes('admin')) {
          await auditService.logAuditEvent({
            req,
            action: 'ADMIN_LOGIN_FAILED',
            targetUserId: user.id,
            targetUserName: user.name,
            targetUserEmail: user.email,
            details: { reason: 'Incorrect password attempt' }
          });
        }
        return res.status(401).json({ error: 'Invalid email or password' });
      }
    } else {
      // Employee Login (Employee ID only)
      if (!employee_id || !employee_id.trim()) {
        return res.status(400).json({ error: 'Employee ID is required' });
      }

      const trimmedEmployeeId = employee_id.trim().toUpperCase();
      const result = await db.query('SELECT * FROM users WHERE employee_id = $1', [trimmedEmployeeId]);
      if (result.rows.length === 0) {
        return res.status(401).json({ error: 'Invalid Employee ID' });
      }

      user = result.rows[0];
      if (user.role === 'admin') {
        return res.status(403).json({ error: 'Admin must log in with email and password' });
      }

      if (!user.is_active) {
        return res.status(403).json({ error: 'Your account has been deactivated' });
      }
    }

    if (user.role === 'admin') {
      await auditService.logAuditEvent({
        req,
        action: 'ADMIN_LOGIN_SUCCESS',
        targetUserId: user.id,
        targetUserName: user.name,
        targetUserEmail: user.email,
        details: { note: 'Admin successfully logged in' }
      });
    }

    // Generate JWT
    const tokenPayload = {
      id: user.id,
      employee_id: user.employee_id,
      email: user.email,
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
        email: user.email,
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
