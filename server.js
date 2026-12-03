const https = require('https');
const http = require('http');
const fs = require('fs');
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const { execFile } = require('child_process');
const os = require('os');
const path = require('path');
require('dotenv').config();

let compression = null;
try { compression = require('compression'); } catch (e) { compression = null; }

const app = express();
const JWT_SECRET = process.env.JWT_SECRET || 'fallback-secret-key-change-me';

app.use(cors());
if (compression) app.use(compression({ level: 6, threshold: 1024 }));
app.use(express.json({ limit: '50mb' }));
// 托管前端静态文件（让域名能直接打开网页）
// app.use(express.static('/var/www/my-ai-space')); // disabled: causes stale files
app.use(express.static(__dirname, {
    etag: true,
    lastModified: true,
    maxAge: '10m',
    setHeaders: function (res, filePath) {
        // HTML / SW / 清单每次校验，避免发版后拿到旧页
        if (/\.html$|sw\.js$|manifest\.json$/.test(filePath)) {
            res.setHeader('Cache-Control', 'no-cache');
        }
    }
}));

const MONGODB_URI = process.env.MONGODB_URI;
mongoose.connect(MONGODB_URI || 'mongodb://localhost:27017/dream_app', {
    useNewUrlParser: true,
    useUnifiedTopology: true,
    serverSelectionTimeoutMS: 5000
})
.then(() => { console.log('✅ MongoDB 连接成功'); ensureSeed(); })
.catch(err => {
    console.error('❌ MongoDB 连接失败:', err.message);
});

// ===== 用户模型 =====
const UserSchema = new mongoose.Schema({
    email: { type: String, required: true, unique: true, lowercase: true },
    password: { type: String, required: true },
    nickname: { type: String, default: '' },
    resetCode: { type: String, default: '' },
    resetCodeExpires: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now }
});

UserSchema.pre('save', async function(next) {
    if (!this.isModified('password')) return next();
    const bcrypt = require('bcryptjs');
    this.password = await bcrypt.hash(this.password, 10);
    next();
});

UserSchema.methods.comparePassword = async function(password) {
    const bcrypt = require('bcryptjs');
    return await bcrypt.compare(password, this.password);
};

const User = mongoose.model('User', UserSchema);

// ===== 邮件发送器 =====
const mailer = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: parseInt(process.env.SMTP_PORT || '465', 10),
    secure: true,
    auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
    }
});


// ===== 用户数据模型（禁用乐观锁版本控制） =====
const UserDataSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    config: { type: mongoose.Schema.Types.Mixed, default: {} },
    roles: { type: mongoose.Schema.Types.Mixed, default: [] },
    diaries: { type: mongoose.Schema.Types.Mixed, default: [] },
    version: { type: Number, default: 1 },
    updatedAt: { type: Date, default: Date.now }
}, { versionKey: false });  // ← 关键修复：禁用 __v

const UserData = mongoose.model('UserData', UserDataSchema);

// ===== 邀请码模型 =====
const InviteCodeSchema = new mongoose.Schema({
    code: { type: String, required: true, unique: true },
    used: { type: Boolean, default: false },
    usedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    usedAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, default: null }
});

const InviteCode = mongoose.model('InviteCode', InviteCodeSchema);

// ===== 商品模型（全局共享商城目录，仅管理员可写） =====
const ADMIN_EMAIL = '2277205709@qq.com';
const ProductSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    price: { type: Number, default: 0 },
    image: { type: String, default: '' },
    description: { type: String, default: '' },
    tag: { type: String, default: '' },
    category: { type: String, default: '生活' },
    onSale: { type: Boolean, default: true },
    isNew: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now }
}, { versionKey: false });
const Product = mongoose.model('Product', ProductSchema);

const CategorySchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    order: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now }
}, { versionKey: false });
const Category = mongoose.model('Category', CategorySchema);

// ===== 管理员校验中间件（须在 authenticate 之后） =====
function requireAdmin(req, res, next) {
    const isAdmin = req.role === 'admin' || req.email === ADMIN_EMAIL;
    if (!isAdmin) return res.status(403).json({ success: false, error: '仅管理员可操作商品' });
    next();
}

// ===== 身份验证中间件 =====
function authenticate(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        console.log('[auth] 401 无 token: ' + req.path);
        return res.status(401).json({ error: '未认证，请先登录' });
    }
    const token = authHeader.split(' ')[1];
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        req.userId = decoded.userId;
        req.role = decoded.role;
        req.email = decoded.email;
        next();
    } catch (error) {
        if (error.name === 'TokenExpiredError') {
            console.log('[auth] 401 token 过期: ' + req.path);
            return res.status(401).json({ error: '登录已过期，请重新登录' });
        }
        console.log('[auth] 401 无效 token: ' + req.path);
        return res.status(401).json({ error: '无效的 token' });
    }
}

// ============================================================
//  📡 路由
// ============================================================

app.get('/health', (req, res) => {
    res.json({ status: 'ok', message: '服务器运行正常' });
});

app.get('/', (req, res) => {
    res.redirect('/index.html');
});

// ============================================================
//  🔑 邀请码系统
// ============================================================

app.post('/api/invite/generate', authenticate, async (req, res) => {
    try {
        const userId = req.userId;
        const user = await User.findById(userId);
        if (!user) {
            return res.status(401).json({ success: false, error: '用户不存在' });
        }

        const ADMIN_EMAIL = '2277205709@qq.com';
        if (user.email !== ADMIN_EMAIL) {
            return res.status(403).json({ success: false, error: '只有管理员可以生成邀请码' });
        }

        const { password } = req.body;
        const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
        if (!ADMIN_PASSWORD) {
            return res.status(500).json({ success: false, error: '管理员密码未配置' });
        }
        if (password !== ADMIN_PASSWORD) {
            return res.status(403).json({ success: false, error: '管理员密码错误' });
        }

        function generateCode() {
            const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
            let code = '';
            for (let i = 0; i < 8; i++) {
                code += chars[Math.floor(Math.random() * chars.length)];
            }
            return code.slice(0, 4) + '-' + code.slice(4, 8);
        }

        let code = generateCode();
        let exists = await InviteCode.findOne({ code });
        while (exists) {
            code = generateCode();
            exists = await InviteCode.findOne({ code });
        }

        const inviteCode = new InviteCode({
            code: code,
            createdBy: userId,
            expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
        });
        await inviteCode.save();

        res.json({
            success: true,
            code: code,
            expiresAt: inviteCode.expiresAt
        });

    } catch (error) {
        console.error('生成邀请码错误:', error);
        res.status(500).json({ success: false, error: '生成失败，请重试' });
    }
});

app.post('/api/invite/verify', async (req, res) => {
    try {
        const { code } = req.body;
        if (!code) {
            return res.json({ valid: false, error: '请输入邀请码' });
        }

        const inviteCode = await InviteCode.findOne({ code });
        if (!inviteCode) {
            return res.json({ valid: false, error: '邀请码不存在' });
        }
        if (inviteCode.used) {
            return res.json({ valid: false, error: '该邀请码已被使用' });
        }
        if (inviteCode.expiresAt && new Date() > inviteCode.expiresAt) {
            return res.json({ valid: false, error: '邀请码已过期' });
        }

        res.json({ valid: true, message: '邀请码有效' });

    } catch (error) {
        console.error('验证邀请码错误:', error);
        res.status(500).json({ valid: false, error: '验证失败' });
    }
});

// ===== 注册（修复版） =====
app.post('/api/auth/register', async (req, res) => {
    try {
        const { email, password, nickname, inviteCode } = req.body;
        const normalizedEmail = email ? String(email).trim().toLowerCase() : '';
        const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

        if (!normalizedEmail || !password) {
            return res.status(400).json({ error: '请填写完整信息' });
        }
        if (!EMAIL_RE.test(normalizedEmail)) {
            return res.status(400).json({ error: '邮箱格式不正确' });
        }
        if (password.length < 6) {
            return res.status(400).json({ error: '密码至少 6 位' });
        }

        const ADMIN_EMAIL = '2277205709@qq.com';
        const isAdmin = normalizedEmail === ADMIN_EMAIL;

        // ===== 如果是普通用户，先验证邀请码（但不消耗） =====
        let usedCode = null;
        if (!isAdmin) {
            if (!inviteCode) {
                return res.status(400).json({ error: '🔑 请输入邀请码' });
            }

            usedCode = await InviteCode.findOne({ code: inviteCode });
            if (!usedCode) {
                return res.status(400).json({ error: '邀请码不存在' });
            }
            if (usedCode.used) {
                return res.status(400).json({ error: '该邀请码已被使用' });
            }
            if (usedCode.expiresAt && new Date() > usedCode.expiresAt) {
                return res.status(400).json({ error: '邀请码已过期' });
            }
        }

        // ===== 检查邮箱是否已注册 =====
        const existingUser = await User.findOne({ email: normalizedEmail });
        if (existingUser) {
            return res.status(400).json({ error: '该邮箱已注册' });
        }

        // ===== 创建用户（先创建，拿到 _id） =====
        const user = new User({ email: normalizedEmail, password, nickname });
        await user.save();

        // ===== 如果是普通用户，标记邀请码为已使用（此时 user._id 已存在） =====
        if (!isAdmin && usedCode) {
            usedCode.used = true;
            usedCode.usedBy = user._id;
            usedCode.usedAt = new Date();
            await usedCode.save();
        }

        // ===== 创建用户数据 =====
        const userData = new UserData({ userId: user._id });
        await userData.save();

        const role = isAdmin ? 'admin' : 'user';

        res.json({
            success: true,
            message: isAdmin ? '✅ 管理员注册成功！' : '✅ 注册成功！',
            user: { id: user._id, email: user.email, nickname: user.nickname, role: role }
        });

    } catch (error) {
        console.error('注册错误:', error);
        res.status(500).json({ error: '注册失败，请稍后重试' });
    }
});

// ===== 登录 =====
app.post('/api/auth/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        const normalizedEmail = email ? String(email).trim().toLowerCase() : '';
        if (!normalizedEmail || !password) {
            return res.status(400).json({ error: '请填写完整信息' });
        }

        const user = await User.findOne({ email: normalizedEmail });
        if (!user) {
            return res.status(401).json({ error: '账号或密码错误' });
        }

        const isMatch = await user.comparePassword(password);
        if (!isMatch) {
            return res.status(401).json({ error: '账号或密码错误' });
        }

        const ADMIN_EMAIL = '2277205709@qq.com';
        const role = (normalizedEmail === ADMIN_EMAIL) ? 'admin' : 'user';

        const token = jwt.sign(
            { userId: user._id.toString(), email: user.email, role: role },
            JWT_SECRET,
            { expiresIn: '30d' }
        );

        res.json({
            success: true,
            token: token,
            user: {
                id: user._id,
                email: user.email,
                nickname: user.nickname || email.split('@')[0],
                role: role
            }
        });

    } catch (error) {
        console.error('登录错误:', error);
        res.status(500).json({ error: '登录失败，请稍后重试' });
    }
});

// ===== 忘记密码：请求验证码 =====
app.post('/api/auth/forgot-password', async (req, res) => {
    try {
        const { email } = req.body;
        const normalizedEmail = email ? String(email).trim().toLowerCase() : '';
        if (!normalizedEmail) return res.status(400).json({ error: '请填写邮箱' });

        const user = await User.findOne({ email: normalizedEmail });
        // 无论用户是否存在，都返回成功，避免暴露注册状态
        if (!user) {
            return res.json({ success: true });
        }

        const code = String(Math.floor(100000 + Math.random() * 900000));
        user.resetCode = code;
        user.resetCodeExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 分钟
        await user.save();

        await mailer.sendMail({
            from: '"LunarReverie" <' + process.env.SMTP_USER + '>',
            to: user.email,
            subject: '【LunarReverie】密码重置验证码',
            text: '你的验证码是：' + code + '，10 分钟内有效。如果这不是你本人操作，请忽略这封邮件。',
            html: '<p>你的验证码是：<b style="font-size:18px;">' + code + '</b></p><p>10 分钟内有效。如果这不是你本人操作，请忽略这封邮件。</p>'
        });

        res.json({ success: true });
    } catch (error) {
        console.error('发送验证码失败:', error);
        res.status(500).json({ error: '发送失败，请稍后重试' });
    }
});

// ===== 忘记密码：重置密码 =====
app.post('/api/auth/reset-password', async (req, res) => {
    try {
        const { email, code, newPassword } = req.body;
        if (!email || !code || !newPassword) {
            return res.status(400).json({ error: '请填写完整信息' });
        }
        if (String(newPassword).length < 6) {
            return res.status(400).json({ error: '密码至少 6 位' });
        }

        const normalizedEmail = email ? String(email).trim().toLowerCase() : '';
        const user = await User.findOne({ email: normalizedEmail });
        if (!user) return res.status(400).json({ error: '验证码错误或已过期' });
        if (!user.resetCode || user.resetCode !== String(code)) {
            return res.status(400).json({ error: '验证码错误或已过期' });
        }
        if (!user.resetCodeExpires || user.resetCodeExpires.getTime() < Date.now()) {
            return res.status(400).json({ error: '验证码错误或已过期' });
        }

        user.password = newPassword;
        user.resetCode = '';
        user.resetCodeExpires = null;
        await user.save();

        res.json({ success: true });
    } catch (error) {
        console.error('重置密码失败:', error);
        res.status(500).json({ error: '重置失败，请稍后重试' });
    }
});

// ===== 保存数据（修复版） =====
function mergeRoleMem(oldRole, newRole) {
    var oldT = Array.isArray(oldRole.memoryTombstones) ? oldRole.memoryTombstones : [];
    var newT = Array.isArray(newRole.memoryTombstones) ? newRole.memoryTombstones : [];
    // 显式恢复列表：仅本次主动恢复的文本，才从删除标记中移除
    var restoreSet = new Set((Array.isArray(newRole.memoryRestored) ? newRole.memoryRestored : []).filter(function (x) { return typeof x === 'string' && x; }));
    var tombSet = new Set(oldT.concat(newT).filter(function (x) { return typeof x === 'string' && x; }));
    var map = new Map();
    var order = [];
    function add(m, isNew) {
        if (!m || typeof m.text !== 'string' || !m.text) return;
        if (tombSet.has(m.text)) return;
        if (map.has(m.text)) {
            var old = map.get(m.text);
            if (isNew && m.level === 'core' && old.level !== 'core') map.set(m.text, m);
        } else { map.set(m.text, m); order.push(m.text); }
    }
    (oldRole.memory || []).forEach(function (m) { add(m, false); });
    (newRole.memory || []).forEach(function (m) { add(m, true); });
    // 不再因新快照现存某条就自动抹除删除标记；只清理显式恢复的文本
    restoreSet.forEach(function (t) { tombSet.delete(t); });
    return {
        memory: order.map(function (t) { return map.get(t); }),
        memoryTombstones: Array.from(tombSet)
    };
}
// ===== 记忆期限兜底清扫（后端执行，不依赖前端页面是否打开） =====
const MEMORY_RULES = {
    RECENT_TO_ARCHIVE_DAYS: 30,
    ARCHIVE_TO_DELETE_DAYS: 45
};
function pruneRoleMemory(role) {
    if (!role || typeof role !== 'object') return role;
    const now = Date.now();
    const DAY = 24 * 60 * 60 * 1000;
    const mem = Array.isArray(role.memory) ? role.memory : [];
    const kept = [];
    mem.forEach((m) => {
        if (!m || typeof m.text !== 'string' || !m.text) return;
        const level = m.level || 'core';
        // 核心记忆永久保留
        if (level === 'core') { kept.push(m); return; }
        let t = typeof m.timestamp === 'number' ? m.timestamp : Date.parse(m.timestamp);
        if (!t || isNaN(t)) { kept.push(m); return; } // 无有效时间戳，不误删
        const ageDays = (now - t) / DAY;
        if (level === 'recent') {
            if (ageDays > MEMORY_RULES.RECENT_TO_ARCHIVE_DAYS) m.level = 'archived';
            kept.push(m); return;
        }
        // archived 与历史旧命名 archive 视同归档，到期直接物理删除
        if (level === 'archived' || level === 'archive') {
            if (ageDays > MEMORY_RULES.ARCHIVE_TO_DELETE_DAYS) return;
            kept.push(m); return;
        }
        kept.push(m);
    });
    role.memory = kept;
    // 删除标记长期保留：它是拦住旧记录从云端/本地旧副本重新并回的依据，
    // 只在显式恢复某条时（mergeRoleMem 按 memoryRestored 移除）才清掉；
    // 不能因为对应记忆已不在现存列表就回收，否则标记丢失后旧记忆会被重新并回（复活）。
    const tomb = Array.isArray(role.memoryTombstones) ? role.memoryTombstones : [];
    role.memoryTombstones = tomb.filter((t) => typeof t === 'string' && t);
    return role;
}

app.post('/api/data/save', authenticate, async (req, res) => {
    try {
        const userId = req.userId;
        let { config, roles, diaries } = req.body;
        console.log('[SAVE] 收到 userId=' + userId + ' roles=' + (Array.isArray(roles) ? roles.length : '非数组') + ' 记忆=' + (Array.isArray(roles) ? roles.map(function (r) { return (r && r.id || '?') + ':' + (r && r.memory ? r.memory.length : 0); }).join(',') : '-'));

        // 清理可能携带的 __v 字段
        if (config && typeof config === 'object') {
            delete config.__v;
        }
        if (roles && Array.isArray(roles)) {
            roles = roles.map(r => {
                if (r && typeof r === 'object') delete r.__v;
                return r;
            });
        }
        if (diaries && Array.isArray(diaries)) {
            diaries = diaries.map(d => {
                if (d && typeof d === 'object') delete d.__v;
                return d;
            });
        }

        let userData = await UserData.findOne({ userId });
        const existingRoles = userData && Array.isArray(userData.roles) ? userData.roles : [];
        if (Array.isArray(roles)) {
            roles = roles.map(function (r) {
                if (!r || typeof r !== 'object') return r;
                const old = existingRoles.find(function (x) { return x && x.id === r.id; });
                if (old) {
                    const merged = mergeRoleMem(old, r);
                    r.memory = merged.memory;
                    r.memoryTombstones = merged.memoryTombstones;
                } else if (!Array.isArray(r.memoryTombstones)) {
                    r.memoryTombstones = [];
                }
                pruneRoleMemory(r); // 后端兜底：期限清扫 + 标记回收
                return r;
            });
        }
        if (userData) {
            userData.config = config || userData.config;
            userData.roles = roles || userData.roles;
            userData.diaries = diaries || userData.diaries;
            userData.updatedAt = new Date();
            await userData.save();
        } else {
            userData = new UserData({ userId, config, roles, diaries });
            await userData.save();
        }
        console.log('[SAVE] 保存成功 version=' + (userData.version || 1));
        if (userData && Array.isArray(userData.roles)) { console.log('[SAVE] 落库记忆=' + userData.roles.map(function (r) { return (r && r.id || '?') + ':' + (r && Array.isArray(r.memory) ? r.memory.length : 0); }).join(',')); }
        res.json({ success: true, version: userData.version || 1 });
    } catch (error) {
        console.error('保存数据错误:', error);
        res.status(500).json({ error: '数据保存失败: ' + error.message });
    }
});

// ===== 加载数据 =====
app.get('/api/data/load', authenticate, async (req, res) => {
    try {
        const userId = req.userId;
        const userData = await UserData.findOne({ userId });
        if (!userData) {
            return res.json({ success: true, data: null, version: 0 });
        }
        res.json({
            success: true,
            data: {
                config: (userData.config && Object.keys(userData.config).length) ? userData.config : null,
                roles: userData.roles || [],
                diaries: userData.diaries || []
            },
            version: userData.version || 1
        });
    } catch (error) {
        console.error('加载数据错误:', error);
        res.status(500).json({ error: '数据加载失败' });
    }
});

app.get('/api/test', (req, res) => {
    res.json({ message: '后端连接成功！' });
});

// ===== 商品/分类首次播种：库为空时从静态 products.json 灌入（幂等，可懒触发） =====
let __seedDone = false;
async function ensureSeed() {
    if (__seedDone) return;
    try {
        const pCount = await Product.countDocuments();
        if (pCount > 0) {
            __seedDone = true;
            const cCount = await Category.countDocuments();
            if (cCount === 0) {
                const cats = (await Product.distinct('category')).filter(Boolean);
                if (cats.length) {
                    await Category.insertMany(cats.map(function(name, i) { return { id: 'cat_' + (i + 1), name: name, order: i }; }));
                    console.log('[products] 补灌分类 ' + cats.length + ' 个');
                }
            }
            console.log('[products] 已有 ' + pCount + ' 件商品');
            return;
        }
        const jsonPath = path.join(__dirname, 'products.json');
        const raw = fs.readFileSync(jsonPath, 'utf8');
        const seed = (JSON.parse(raw).products) || [];
        if (!seed.length) { __seedDone = true; return; }
        await Product.insertMany(seed.map(function(p) {
            return {
                id: p.id,
                name: p.name,
                price: Number(p.price) || 0,
                image: p.image || '',
                description: p.description || '',
                tag: p.tag || '',
                category: p.category || '生活',
                onSale: true
            };
        }));
        const cats = [];
        seed.forEach(function(p) { const c = p.category || '生活'; if (cats.indexOf(c) === -1) cats.push(c); });
        const cCount = await Category.countDocuments();
        if (cCount === 0 && cats.length) {
            await Category.insertMany(cats.map(function(name, i) { return { id: 'cat_' + (i + 1), name: name, order: i }; }));
        }
        __seedDone = true;
        console.log('[products] 首次播种 ' + seed.length + ' 件商品，分类 ' + cats.length + ' 个');
    } catch (e) {
        console.error('[products] 播种失败:', e && e.message);
    }
}

const httpsOptions = {
  key: fs.readFileSync('/etc/letsencrypt/live/lunar-reverie.top/privkey.pem'),
  cert: fs.readFileSync('/etc/letsencrypt/live/lunar-reverie.top/fullchain.pem')
};

// 保持原来的 3000 端口（内网/测试用）
app.listen(3000, () => {
  console.log('HTTP Server running on port 3000');
});

// 新增 HTTPS 443 端口（对外服务）
https.createServer(httpsOptions, app).listen(443, () => {
  console.log('HTTPS Server running on port 443');
});
// ===== tmp-img 中转图片 TTL 清扫：转码 JPEG 仅供 WebView 临时加载，超过 1 小时自动删除防止磁盘累积 =====
const TMP_IMG_DIR = path.join(__dirname, 'tmp-img');
const TMP_IMG_TTL_MS = 60 * 60 * 1000; // 1 小时
function sweepTmpImg() {
    try {
        fs.mkdirSync(TMP_IMG_DIR, { recursive: true });
        let names;
        try { names = fs.readdirSync(TMP_IMG_DIR); } catch (_) { return; }
        const now = Date.now();
        let removed = 0;
        for (const name of names) {
            if (!/\.jpg$/i.test(name)) continue;
            const p = path.join(TMP_IMG_DIR, name);
            try {
                const st = fs.statSync(p);
                if (now - st.mtimeMs > TMP_IMG_TTL_MS) { fs.unlinkSync(p); removed++; }
            } catch (_) {}
        }
        if (removed > 0) console.log('[tmp-img] swept', removed, 'expired jpg(s)');
    } catch (e) { console.error('[tmp-img] sweep failed:', e && e.message); }
}
sweepTmpImg();
setInterval(sweepTmpImg, 60 * 60 * 1000).unref();
setTimeout(function(){ sweepOrphanProductImg(); }, 30 * 1000);
setInterval(sweepOrphanProductImg, 60 * 60 * 1000).unref();
// ===== 后端主动信定时任务：App 离线也能收到来信 =====
function parseLetterReplyServer(raw) {
  if (!raw) return null;
  raw = String(raw).replace(/\\n/g, '\n');
  var title = '', salutation = '', body = '', signature = '', m;
  if ((m = raw.match(/(?:标题|題目|title)[:：\]】]\s*(.+?)(?:\n|$)/i))) title = m[1].trim().replace(/[】\]]$/, '');
  if ((m = raw.match(/(?:称呼|致|to)[:：\]】]\s*(.+?)(?:\n|$)/i))) salutation = m[1].trim().replace(/[】\]]$/, '');
  if ((m = raw.match(/(?:落款|署名|from)[:：\]】]\s*(.+?)(?:\n|$)/i))) signature = m[1].trim().replace(/[】\]]$/, '');
  if ((m = raw.match(/(?:正文|内容|body)[:：\]】]\s*([\s\S]+?)(?=\n\s*(?:落款|署名|from)[:：\]】]|$)/i))) body = m[1].trim().replace(/^[】\]]/, '');
  if (!body && !title && !salutation && !signature) body = raw.trim();
  if (!body) body = raw.trim();
  return { title: title, salutation: salutation, content: body, signature: signature };
}

function serverShouldWriteLetter(cfg, role, now) {
  var hour = new Date().getHours();
  var lastChatTs = (cfg.lastChatVisit && cfg.lastChatVisit[role.id]) || 0;
  if (hour >= 19 && hour < 22) return '晚上空闲下来，你想给她写封信，说说最近的近况。';
  if (lastChatTs) {
    var daysAway = (now - lastChatTs) / (24 * 3600 * 1000);
    if (daysAway >= 7) return '她已经有些日子没来了，你有点想她，想写封信跟她说说话。';
  }
  return null;
}

async function serverCallLetterAi(cfg, role, reason) {
  var mode = cfg.accessMode || 'direct';
  var apiKey, endpoint, model;
  if (mode === 'direct') {
    apiKey = cfg.apiKey; endpoint = 'https://api.deepseek.com/v1'; model = cfg.model || 'deepseek-v4-pro';
  } else if (mode === 'relay') {
    apiKey = cfg.relayApiKey || cfg.apiKey; endpoint = cfg.relayEndpoint; model = cfg.relayModel || 'gpt-3.5-turbo';
  } else {
    apiKey = cfg.websearchApiKey; endpoint = cfg.websearchEndpoint || 'https://dashscope.aliyuncs.com/compatible-mode/v1'; model = cfg.websearchModel || 'qwen-plus';
  }
  if (!apiKey || !endpoint) throw new Error('未配置 API');

  var state = role.extendedState || {};
  var lifeLogs = (state.lifeLogs || []).slice(-5);
  var memories = (Array.isArray(role.memory) ? role.memory : []).filter(function(x){ return x.level === 'core' || !x.level; }).slice(0, 5);
  var lifeLogsText = lifeLogs.length ? '【最近的生活片段】\n' + lifeLogs.map(function(l){ return '- ' + (l.emoji || '') + ' ' + (l.content || ''); }).join('\n') + '\n\n' : '';
  var memoriesText = memories.length ? '【你记得的关于她的事】\n' + memories.map(function(x){ return '- ' + (x.text || ''); }).join('\n') + '\n\n' : '';

  var sys = '你正在以「' + role.name + '」的身份，主动给用户写一封信。\n\n'
    + '【你的人格】\n人设：' + (role.persona || '一个真实的人') + '\n背景：' + (role.background || '') + '\n说话风格：' + (role.style || '自然、温柔') + '\n' + (role.extra ? '其他：' + role.extra + '\n' : '') + '\n'
    + '【写这封信的原因】\n' + reason + '\n\n' + lifeLogsText + memoriesText
    + '【写信要求】\n1. 这是一封主动写给她的信，不是回复她的信\n2. 允许碎碎念、分享近况、发表看法、写心事\n3. 要有画面感、有细节，像真人在写信一样\n4. 可以提上面【生活片段】里的事，让信更真实\n5. 语气完全符合你的人格设定\n6. 不要用任何 emoji 和表情符号\n7. 不要用动作描写（如「我笑了笑」），只写心里话\n8. 字数 200-350 字，不能少于 200 字\n9. 绝对不能返回空内容\n\n'
    + '【输出格式】\n严格按下面格式输出，不要有任何多余内容：\n标题：（10 字以内，有画面感的短句）\n称呼：（怎么称呼对方，符合你俩关系）\n正文：（信的内容，200-350 字，可以分段，用换行符分行）\n落款：（怎么署名，比如「爱你的 XXX」）';

  var ctrl = new AbortController();
  var timeoutId = setTimeout(function(){ ctrl.abort(); }, 60000);
  try {
    var resp = await fetch(endpoint.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
      body: JSON.stringify({ model: model, messages: [{ role: 'system', content: sys }, { role: 'user', content: '请写这封信。' }], temperature: 0.9, max_tokens: 1200 }),
      signal: ctrl.signal
    });
    clearTimeout(timeoutId);
    if (!resp.ok) { var et = await resp.text(); throw new Error('API 错误 (' + resp.status + '): ' + et.slice(0, 150)); }
    var data = await resp.json();
    if (!data.choices || !data.choices[0] || !data.choices[0].message) throw new Error('AI 返回格式异常');
    var raw = data.choices[0].message.content || '';
    if (!raw || !raw.trim()) throw new Error('AI 返回空内容');
    return parseLetterReplyServer(raw);
  } catch (e) { clearTimeout(timeoutId); throw e; }
}

async function scanAutoLetters() {
  var now = Date.now();
  var users;
  try { users = await UserData.find({}); } catch (e) { console.error('[autoLetter] 扫描失败:', e && e.message); return; }
  console.log('[autoLetter] 扫描 ' + users.length + ' 个用户');
  for (const ud of users) {
    try {
      var cfg = ud.config || {};
      if (cfg.autoLetterEnabled === false) continue;
      var roles = Array.isArray(ud.roles) ? ud.roles : [];
      if (!roles.length) continue;
      if (!cfg.letterAutoState) cfg.letterAutoState = { lastAutoLetterAt: {}, lastReceivedAutoAt: null };
      var st = cfg.letterAutoState;
      if (!st.lastAutoLetterAt) st.lastAutoLetterAt = {};
      if (st.lastReceivedAutoAt && now - st.lastReceivedAutoAt < 24 * 3600 * 1000) continue;

      for (const role of roles) {
        if (!role || !role.id) continue;
        var lastAt = st.lastAutoLetterAt[role.id] || 0;
        if (lastAt && now - lastAt < 7 * 24 * 3600 * 1000) continue;
        var reason = serverShouldWriteLetter(cfg, role, now);
        if (!reason) continue;
        var parsed;
        try { parsed = await serverCallLetterAi(cfg, role, reason); }
        catch (e) { console.error('[autoLetter] 生成失败 ' + (role.name || role.id) + ':', e.message); continue; }
        if (!parsed || !parsed.content || !parsed.content.trim()) { console.warn('[autoLetter] 内容为空，跳过 ' + (role.name || role.id)); continue; }
        var letter = {
          id: 'letter_auto_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
          roleId: role.id, from: 'assistant', to: '我',
          title: parsed.title || '', salutation: parsed.salutation || '亲爱的你：',
          content: parsed.content, signature: parsed.signature || role.name,
          createdAt: new Date().toISOString(), readAt: null, replyTo: null,
          isFavorite: false, isAutoLetter: true
        };
        if (!Array.isArray(cfg.letters)) cfg.letters = [];
        cfg.letters.push(letter);
        st.lastAutoLetterAt[role.id] = now;
        st.lastReceivedAutoAt = now;
        ud.config = cfg;
        await ud.save();
        console.log('[autoLetter] ✅ ' + (role.name || role.id) + ' 主动信已生成');
        break; // 每用户本轮最多一封
      }
    } catch (e) { console.error('[autoLetter] 用户处理失败:', e && e.message); }
  }
}

setTimeout(function(){ scanAutoLetters(); }, 30000);
setInterval(scanAutoLetters, 60 * 60 * 1000).unref();

app.post('/api/save_memory', authenticate, async (req, res) => { const { characterId, memoryText } = req.body; const userId = req.userId; const { syncMemory } = require('./sync-brain.js'); try { const result = await syncMemory(userId, characterId, memoryText); res.json({ success: true, result: result }); } catch(e) { res.json({ success: false, error: e.message }); } });
// 大脑上下文桥接：检索该角色相关记忆 + 情绪/关系状态（只读；大脑不可用则降级为空，不阻断聊天）
app.get('/api/brain/context', authenticate, async (req, res) => {
    try {
        const userId = req.userId;
        const roleId = req.query.roleId;
        const message = String(req.query.message || '').slice(0, 16000);
        if (!roleId) return res.json({ success: true, memories: [], emotionNote: null, degraded: true });
        const userData = await UserData.findOne({ userId });
        const role = (userData && Array.isArray(userData.roles) ? userData.roles : []).find(r => r && r.id === roleId);
        const characterId = userId + ':' + roleId;
        const name = role ? role.name : 'AI 伴侣';
        const persona = role ? [role.persona, role.background, role.style, role.extra].filter(Boolean).join('\n') : '';
        const { ensureCharacter, getContext, brainGet, syncMemories } = require('./brain-bridge.js');
        try { await ensureCharacter(characterId, name, persona); } catch (e) { console.error('[BRAIN] 建档失败:', e.message); }
        // 首次进入时把 MongoDB 既有记忆幂等灌入大脑（大脑该角色记忆为空才灌，避免每轮重复）
        try {
            const memList = Array.isArray(role && role.memory) ? role.memory : [];
            if (memList.length) {
                const conv = await brainGet('conversation', { character_id: characterId });
                const existing = Array.isArray(conv && conv.memories) ? conv.memories.length : 0;
                if (existing === 0) {
                    const synced = await syncMemories(characterId, memList);
                    console.log('[BRAIN] 记忆灌入 ' + characterId + ' added=' + synced.added + ' skipped=' + synced.skipped);
                }
            }
        } catch (e) { console.error('[BRAIN] 记忆同步失败:', e.message); }
        const ctx = await getContext(characterId, message);
        res.json({ success: true, memories: ctx.memories, emotionNote: ctx.emotionNote, degraded: ctx.degraded });
    } catch (e) {
        res.json({ success: true, memories: [], emotionNote: null, degraded: true });
    }
});

// 大脑情绪推进：把本轮对话按本地规则映射成 Appraisal，让情绪/关系随对话演变；失败静默降级，不阻断聊天。
app.post('/api/brain/advance', authenticate, async (req, res) => {
    try {
        const userId = req.userId;
        const roleId = req.body.roleId;
        const message = String(req.body.message || '').slice(0, 16000);
        const reply = String(req.body.reply || '').slice(0, 16000);
        if (!roleId) return res.json({ success: true, emotionNote: null, degraded: true });
        const userData = await UserData.findOne({ userId });
        const role = (userData && Array.isArray(userData.roles) ? userData.roles : []).find(r => r && r.id === roleId);
        const characterId = userId + ':' + roleId;
        const name = role ? role.name : 'AI 伴侣';
        const persona = role ? [role.persona, role.background, role.style, role.extra].filter(Boolean).join('\n') : '';
        const { ensureCharacter, applyAppraisal } = require('./brain-bridge.js');
        const { evaluateAppraisal } = require('./appraisal-rules.js');
        try { await ensureCharacter(characterId, name, persona); } catch (e) { console.error('[BRAIN] 建档失败:', e.message); }
        const appraisal = evaluateAppraisal(message, reply);
        let emotionNote = null;
        try {
            const advanced = await applyAppraisal(characterId, appraisal);
            if (advanced && advanced.note) emotionNote = advanced.note;
        } catch (e) { console.error('[BRAIN] 情绪推进失败:', e.message); }
        res.json({ success: true, emotionNote, degraded: emotionNote == null });
    } catch (e) {
        res.json({ success: true, emotionNote: null, degraded: true });
    }
});
// 大脑记忆增量同步：把 App 新产生的记忆回写大脑（HTTP remember，与建档/检索同一 characterId；失败静默降级，不阻断聊天）
app.post('/api/brain/memory', authenticate, async (req, res) => {
    try {
        const userId = req.userId;
        const roleId = req.body.roleId;
        const memoryText = String(req.body.text || '').trim();
        const level = req.body.level || 'recent';
        if (!roleId || !memoryText) return res.json({ success: true, degraded: true });
        const userData = await UserData.findOne({ userId });
        const role = (userData && Array.isArray(userData.roles) ? userData.roles : []).find(r => r && r.id === roleId);
        const characterId = userId + ':' + roleId;
        const name = role ? role.name : 'AI 伴侣';
        const persona = role ? [role.persona, role.background, role.style, role.extra].filter(Boolean).join('\n') : '';
        const { ensureCharacter, rememberMemory } = require('./brain-bridge.js');
        try { await ensureCharacter(characterId, name, persona); } catch (e) { console.error('[BRAIN] 建档失败:', e.message); }
        const key = 'mem_' + crypto.createHash('sha1').update(memoryText).digest('hex').slice(0, 16);
        const category = level === 'core' ? 'identity' : 'preference';
        const clipped = memoryText.slice(0, 2000);
        try {
            await rememberMemory(characterId, { key, text: clipped, category, source_quote: clipped });
            res.json({ success: true });
        } catch (e) {
            console.error('[BRAIN] 记忆回写失败:', e.message);
            res.json({ success: false, error: e.message });
        }
    } catch (e) {
        res.json({ success: true, degraded: true });
    }
});

// 大脑删除对齐：删除角色时清掉大脑该角色全部记录；失败静默降级，不阻断前端保存。
app.post('/api/brain/forget', authenticate, async (req, res) => {
  try {
    const userId = req.userId;
    const roleId = req.body.roleId;
    if (!roleId) return res.json({ success: true, degraded: true });
    const characterId = userId + ':' + roleId;
    const { forgetCharacter } = require('./brain-bridge.js');
    try { await forgetCharacter(characterId); console.log('[BRAIN] 已清理大脑角色 ' + characterId); }
    catch (e) { console.error('[BRAIN] 角色大脑清理失败:', e.message); }
    res.json({ success: true });
  } catch (e) { res.json({ success: true, degraded: true }); }
});

// 大脑删除对齐：删除单条记忆时同步从大脑移除（按文本归一化匹配；失败静默降级）。
app.post('/api/brain/forget_memory', authenticate, async (req, res) => {
  try {
    const userId = req.userId;
    const roleId = req.body.roleId;
    const memoryText = String(req.body.text || '').trim();
    if (!roleId || !memoryText) return res.json({ success: true, degraded: true });
    const characterId = userId + ':' + roleId;
    const { forgetMemory } = require('./brain-bridge.js');
    try {
      const r = await forgetMemory(characterId, memoryText);
      res.json({ success: true, removed: r.removed });
    } catch (e) {
      console.error('[BRAIN] 记忆大脑清理失败:', e.message);
      res.json({ success: true, degraded: true });
    }
  } catch (e) { res.json({ success: true, degraded: true }); }
});
// ===== 商品目录：读取（登录即可；普通用户仅见在售，管理员见全部） =====
app.get('/api/products', authenticate, async (req, res) => {
    try {
        await ensureSeed();
        const isAdmin = req.role === 'admin' || req.email === ADMIN_EMAIL;
        const filter = isAdmin ? {} : { onSale: true };
        const list = await Product.find(filter).sort({ createdAt: 1 }).lean();
        res.json({ success: true, products: list, isAdmin: isAdmin });
    } catch (e) {
        res.status(500).json({ success: false, error: e && e.message });
    }
});

// 新增商品（管理员）
app.post('/api/products', authenticate, requireAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const price = Number(b.price);
        if (!b.name || !String(b.name).trim()) return res.status(400).json({ success: false, error: '缺少商品名称' });
        const id = b.id || ('p_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'));
        const existing = await Product.findOne({ id: id });
        if (existing) return res.status(400).json({ success: false, error: '商品 id 已存在' });
        console.log('[product-save] POST', id, 'image=', JSON.stringify(b.image || ''));
        const doc = await Product.create({
            id: id,
            name: String(b.name).trim(),
            price: isNaN(price) ? 0 : price,
            image: String(b.image || ''),
            description: String(b.description || ''),
            tag: String(b.tag || ''),
            category: String(b.category || '生活'),
            onSale: b.onSale !== false,
            isNew: b.isNew !== false
        });
        res.json({ success: true, product: doc.toObject() });
    } catch (e) {
        res.status(500).json({ success: false, error: e && e.message });
    }
});

// 编辑 / 上下架（管理员）
app.put('/api/products/:id', authenticate, requireAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const update = { updatedAt: Date.now() };
        if (b.name !== undefined) update.name = String(b.name).trim();
        if (b.price !== undefined) { const p = Number(b.price); update.price = isNaN(p) ? 0 : p; }
        if (b.image !== undefined) update.image = String(b.image || '');
        if (b.description !== undefined) update.description = String(b.description || '');
        if (b.tag !== undefined) update.tag = String(b.tag || '');
        if (b.category !== undefined) update.category = String(b.category || '生活');
        if (b.onSale !== undefined) update.onSale = !!b.onSale;
        if (b.isNew !== undefined) update.isNew = !!b.isNew;
        const oldDoc = await Product.findOne({ id: req.params.id });
        if (!oldDoc) return res.status(404).json({ success: false, error: '商品不存在' });
        console.log('[product-save] PUT', req.params.id, 'image=', JSON.stringify(b.image === undefined ? '<undefined>' : b.image || ''));
        if (update.image !== undefined && oldDoc.image && oldDoc.image !== update.image) removeProductImage(oldDoc.image);
        const doc = await Product.findOneAndUpdate({ id: req.params.id }, { $set: update }, { new: true, runValidators: true });
        res.json({ success: true, product: doc.toObject() });
    } catch (e) {
        res.status(500).json({ success: false, error: e && e.message });
    }
});

// 删除商品（管理员）：同步删除本地旧图（外链/占位图不动）
app.delete('/api/products/:id', authenticate, requireAdmin, async (req, res) => {
    try {
        const doc = await Product.findOneAndDelete({ id: req.params.id });
        if (!doc) return res.status(404).json({ success: false, error: '商品不存在' });
        removeProductImage(doc.image);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e && e.message });
    }
});

// ===== 商品本地图片清理：仅处理 product-img 目录下由本服务生成的 jpg；外链/空/占位图不动 =====
const PRODUCT_IMG_DIR = path.join(__dirname, 'product-img');
function safeProductImageName(imageUrl) {
    if (!imageUrl) return null;
    const m = /^\/product-img\/([^\/\\]+)$/.exec(String(imageUrl));
    if (!m) return null;
    const name = path.basename(m[1]);
    return /\.jpg$/i.test(name) ? name : null;
}
function removeProductImage(imageUrl) {
    const name = safeProductImageName(imageUrl);
    if (!name) return;
    try { fs.unlinkSync(path.join(PRODUCT_IMG_DIR, name)); } catch (_) {}
}
// 清理未被任何商品引用的孤儿图（宽限 10 分钟，避免误删刚上传尚未保存的图）
async function sweepOrphanProductImg() {
    try {
        fs.mkdirSync(PRODUCT_IMG_DIR, { recursive: true });
        const refs = new Set();
        const all = await Product.find({}, 'image').lean();
        all.forEach(function(p) { const n = safeProductImageName(p.image); if (n) refs.add(n); });
        let names;
        try { names = fs.readdirSync(PRODUCT_IMG_DIR); } catch (_) { return; }
        const now = Date.now(), GRACE = 10 * 60 * 1000;
        let removed = 0;
        names.forEach(function(name) {
            if (!/\.jpg$/i.test(name) || refs.has(name)) return;
            try {
                const st = fs.statSync(path.join(PRODUCT_IMG_DIR, name));
                if (now - st.mtimeMs > GRACE) { fs.unlinkSync(path.join(PRODUCT_IMG_DIR, name)); removed++; }
            } catch (_) {}
        });
        if (removed > 0) console.log('[product-img] swept ' + removed + ' orphan jpg(s)');
    } catch (e) { console.error('[product-img] sweep failed:', e && e.message); }
}

// 商品图片上传（管理员；落持久目录 product-img，不参与 tmp-img 一小时清扫）
app.post('/api/product-image', authenticate, requireAdmin, async (req, res) => {
    try {
        const dataUrl = req.body && req.body.dataUrl;
        if (!dataUrl) return res.status(400).json({ success: false, error: 'missing image data' });
        const mimeMatch = /^data:([^;]+);/.exec(String(dataUrl));
        const mime = mimeMatch ? mimeMatch[1].toLowerCase() : '';
        const jpg = /heic|heif/.test(mime) ? await convertHeicToJpegBuffer(dataUrl) : await convertRasterToJpeg(dataUrl);
        const sid = crypto.randomBytes(8).toString('hex');
        const dir = path.join(__dirname, 'product-img');
        try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
        fs.writeFileSync(path.join(dir, sid + '.jpg'), jpg);
        res.json({ success: true, url: '/product-img/' + sid + '.jpg' });
    } catch (e) {
        console.error('[product-image] fail: mime=', mime, 'len=', dataUrl ? dataUrl.length : 0, '|', e && e.message);
        res.status(500).json({ success: false, error: e && e.message ? e.message : String(e) });
    }
});

// ===== 分类目录：读取登录即可；写操作仅管理员 =====
app.get('/api/categories', authenticate, async (req, res) => {
    try {
        await ensureSeed();
        const list = await Category.find({}).sort({ order: 1, createdAt: 1 }).lean();
        res.json({ success: true, categories: list });
    } catch (e) {
        res.status(500).json({ success: false, error: e && e.message });
    }
});

app.post('/api/categories', authenticate, requireAdmin, async (req, res) => {
    try {
        const name = String((req.body || {}).name || '').trim();
        if (!name) return res.status(400).json({ success: false, error: '缺少分类名称' });
        const dup = await Category.findOne({ name: name });
        if (dup) return res.status(400).json({ success: false, error: '分类已存在' });
        const maxOrder = await Category.countDocuments();
        const doc = await Category.create({
            id: 'cat_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
            name: name,
            order: maxOrder
        });
        res.json({ success: true, category: doc.toObject() });
    } catch (e) {
        res.status(500).json({ success: false, error: e && e.message });
    }
});

app.put('/api/categories/:id', authenticate, requireAdmin, async (req, res) => {
    try {
        const name = String((req.body || {}).name || '').trim();
        if (!name) return res.status(400).json({ success: false, error: '缺少分类名称' });
        const doc = await Category.findOne({ id: req.params.id });
        if (!doc) return res.status(404).json({ success: false, error: '分类不存在' });
        const oldName = doc.name;
        doc.name = name;
        await doc.save();
        if (oldName !== name) { await Product.updateMany({ category: oldName }, { $set: { category: name } }); }
        res.json({ success: true, category: doc.toObject() });
    } catch (e) {
        res.status(500).json({ success: false, error: e && e.message });
    }
});

app.delete('/api/categories/:id', authenticate, requireAdmin, async (req, res) => {
    try {
        const doc = await Category.findOne({ id: req.params.id });
        if (!doc) return res.status(404).json({ success: false, error: '分类不存在' });
        const used = await Product.countDocuments({ category: doc.name });
        if (used > 0) return res.status(400).json({ success: false, error: '该分类下还有 ' + used + ' 件商品，请先移走再删除' });
        await Category.deleteOne({ id: req.params.id });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ success: false, error: e && e.message });
    }
});

// ===== HEIC/HEIF 图片转码：服务器端用 libheif 解码为 JPEG（鸿蒙 WebView 不支持 HEIC）=====
function convertHeicToJpegBuffer(dataUrl) {
    return new Promise((resolve, reject) => {
        const m = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
        if (!m) return reject(new Error('bad dataUrl'));
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length > 20 * 1024 * 1024) return reject(new Error('image too large (>20MB)'));
        const id = crypto.randomBytes(8).toString('hex');
        const dir = os.tmpdir();
        const inF = path.join(dir, 'hep_' + id + '.heic');
        const outF = path.join(dir, 'hep_' + id + '.jpg');
        const sizedF = path.join(dir, 'hep_' + id + '_s.jpg');
        let cleaned = false;
        const cleanup = () => {
            if (cleaned) return; cleaned = true;
            try { fs.unlinkSync(inF); } catch (_) {}
            try { fs.unlinkSync(outF); } catch (_) {}
            try { fs.unlinkSync(sizedF); } catch (_) {}
        };
        fs.writeFileSync(inF, buf);
        execFile('heif-convert', ['-q', '85', inF, outF], { timeout: 20000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) {
                const detail = (err && err.stderr ? String(err.stderr) : String(stderr || '')).slice(0, 300);
                cleanup();
                err.message = (err.message || 'heif-convert failed') + ' | stderr: ' + detail;
                return reject(err);
            }
            execFile('convert', [outF, '-resize', '1280x1280>', '-quality', '70', sizedF], { timeout: 20000, maxBuffer: 20 * 1024 * 1024 }, (err2, so2, se2) => {
                let jpg = null;
                try { if (!err2) jpg = fs.readFileSync(sizedF); } catch (e) { err2 = err2 || e; }
                cleanup();
                if (err2) {
                    const detail = (err2 && err2.stderr ? String(err2.stderr) : String(se2 || '')).slice(0, 300);
                    err2.message = (err2.message || 'resize failed') + ' | stderr: ' + detail;
                    return reject(err2);
                }
                if (!jpg || jpg.length === 0) return reject(new Error('empty convert result'));
                resolve(jpg);
            });
        });
    });
}

// 普通位图（JPEG/PNG/WebP/GIF）统一压成 JPEG：白底去透明、最长边 1280、质量 70
function convertRasterToJpeg(dataUrl) {
    return new Promise((resolve, reject) => {
        const m = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
        if (!m) return reject(new Error('bad dataUrl'));
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length > 20 * 1024 * 1024) return reject(new Error('image too large (>20MB)'));
        const rmm = /^data:([^;]+);/.exec(String(dataUrl || ''));
        const rmime = rmm ? rmm[1].toLowerCase() : '';
        const rext = /png/.test(rmime) ? 'png' : /webp/.test(rmime) ? 'webp' : /gif/.test(rmime) ? 'gif' : /avif/.test(rmime) ? 'avif' : 'img';
        const id = crypto.randomBytes(8).toString('hex');
        const dir = os.tmpdir();
        const inF = path.join(dir, 'ras_' + id + '.' + rext);
        const outF = path.join(dir, 'ras_' + id + '.jpg');
        fs.writeFileSync(inF, buf);
        execFile('convert', [inF, '-background', 'white', '-flatten', '-resize', '1280x1280>', '-quality', '70', outF],
            { timeout: 20000, maxBuffer: 20 * 1024 * 1024 }, (err, so, se) => {
                let jpg = null;
                try { if (!err) jpg = fs.readFileSync(outF); } catch (e) { err = err || e; }
                try { fs.unlinkSync(inF); } catch (_) {}
                try { fs.unlinkSync(outF); } catch (_) {}
                if (err) {
                    const detail = (err && err.stderr ? String(err.stderr) : String(se || '')).slice(0, 300);
                    err.message = 'convert failed | stderr: ' + detail;
                    return reject(err);
                }
                if (!jpg || jpg.length === 0) return reject(new Error('empty convert result'));
                resolve(jpg);
            });
    });
}

app.post('/api/convert-image', authenticate, async (req, res) => {
    try {
        const dataUrl = req.body && req.body.dataUrl;
        console.log('[convert-image] recv, dataUrl len=', dataUrl ? dataUrl.length : 0);
        if (!dataUrl) return res.status(400).json({ success: false, error: 'missing image data' });
        const jpg = await convertHeicToJpegBuffer(dataUrl);
        const sid = crypto.randomBytes(8).toString('hex');
        const staticDir = path.join(__dirname, 'tmp-img');
        try { fs.mkdirSync(staticDir, { recursive: true }); } catch (_) {}
        const outStatic = path.join(staticDir, sid + '.jpg');
        fs.writeFileSync(outStatic, jpg);
        console.log('[convert-image] ok, jpg bytes=', jpg.length, 'file=', sid + '.jpg');
        res.json({ success: true, url: '/tmp-img/' + sid + '.jpg' });
    } catch (e) {
        console.error('[convert-image] fail:', e && e.message, 'code=', e && e.code);
        res.status(500).json({ success: false, error: e && e.message ? e.message : String(e) });
    }
});;

// ===== 🔊 TTS 音频中转下载：服务端拉取百炼 OSS 临时链，不落盘回传前端（绕开浏览器跨域/混合内容） =====
function fetchRemoteAudio(targetUrl, redirectCount) {
  redirectCount = redirectCount || 0;
  return new Promise(function(resolve, reject) {
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { return reject(new Error('invalid url')); }
    if (!/^https?:$/.test(parsed.protocol)) return reject(new Error('bad protocol'));
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.get(targetUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, function(res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if (redirectCount >= 5) return reject(new Error('too many redirects'));
        res.resume();
        return fetchRemoteAudio(new URL(res.headers.location, targetUrl).href, redirectCount + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('remote status ' + res.statusCode)); }
      const chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() {
        resolve({ buffer: Buffer.concat(chunks), contentType: res.headers['content-type'] || 'audio/mpeg' });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(15000, function() { req.destroy(new Error('remote timeout')); });
  });
}

// 服务端 POST JSON 到外部 TTS 接口（绕开浏览器/WebView 直连跨域与网络限制）
function postJsonToUrl(targetUrl, body, apiKey, timeoutMs) {
  return new Promise(function(resolve, reject) {
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { return reject(new Error('invalid endpoint')); }
    const lib = parsed.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);
    const u = new URL(targetUrl);
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, function(res) {
      const chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() { resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }); });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs || 10000, function() { req.destroy(new Error('tts remote timeout')); });
    req.write(payload);
    req.end();
  });
}

// TTS 合成代理：服务端调百炼拿音频链接，再拉 OSS 二进制，回传 base64（不落盘）
app.post('/api/tts/synthesize', authenticate, async (req, res) => {
  try {
    console.log('[tts/synth] hit bodyKeys=' + Object.keys(req.body || {}).join(','));
    const { text, voiceId, model, rate, pitch, apiKey: rawKey, endpoint, instruction, provider } = req.body || {};
    const apiKey = String(rawKey || '').trim().replace(/^Bearer\s+/i, '').trim();
    if (!text || !voiceId || !apiKey) return res.status(400).json({ success: false, error: 'missing text/voiceId/apiKey' });
    const isMoss = provider === 'moss';
    let ttsUrl, body;
    if (isMoss) {
      const mBase = (endpoint || 'https://api.mosi.cn').replace(/\/+$/, '');
      let mHost;
      try { mHost = new URL(mBase).hostname; } catch (e) { return res.status(400).json({ success: false, error: 'bad endpoint' }); }
      if (!/mosi\.cn$/.test(mHost)) return res.status(403).json({ success: false, error: 'endpoint not allowed' });
      ttsUrl = mBase + '/v1/audio/speech';
      body = {
        model: model || 'moss-tts-1.5-flash',
        input: text,
        voice_id: voiceId,
        response_format: 'mp3',
        delivery_method: 'url'
      };
    } else {
      const base = endpoint || 'https://dashscope.aliyuncs.com';
      let host;
      try { host = new URL(base).hostname; } catch (e) { return res.status(400).json({ success: false, error: 'bad endpoint' }); }
      if (!/aliyuncs\.com$/.test(host)) return res.status(403).json({ success: false, error: 'endpoint not allowed' });
      ttsUrl = base.replace(/\/+$/, '') + '/api/v1/services/audio/tts/SpeechSynthesizer';
      const ttsInput = { text: text, voice: voiceId, format: 'mp3', sample_rate: 22050, volume: 50, rate: rate || 1.0, pitch: pitch || 1.0 };
      var ttsInstruction = String(instruction || '').trim();
      if (ttsInstruction) ttsInput.instruction = ttsInstruction.slice(0, 100);
      body = { model: model || 'cosyvoice-v3.5-plus', input: ttsInput };
    }
    console.log('[tts/synth] start provider=' + (isMoss ? 'moss' : 'bailian') + ' voice=' + voiceId + ' textlen=' + text.length + ' keyLen=' + apiKey.length + ' keyPrefix=' + apiKey.slice(0, 6));
    const r = await postJsonToUrl(ttsUrl, body, apiKey, 20000);
    let result = null;
    try { result = JSON.parse(r.text); } catch (e) { result = null; }
    if (r.status !== 200 || !result) {
      console.error('[tts/synth] upstream status', r.status, (r.text || '').slice(0, 200));
      return res.status(502).json({ success: false, error: 'TTS 上游错误 (' + r.status + '): ' + (r.text || '').slice(0, 200) });
    }
    const outAudio = (result.output && result.output.audio) || result.audio || {};
    const audioUrl = outAudio.url || result.url || null;
    const audioB64 = outAudio.data || result.data || null;
    let audioBuffer, contentType = outAudio.content_type || outAudio.contentType || 'audio/mpeg', duration = outAudio.duration || 0;
    if (audioUrl) {
      const audio = await fetchRemoteAudio(audioUrl);
      audioBuffer = audio.buffer;
      contentType = audio.contentType || contentType;
    } else if (audioB64) {
      audioBuffer = Buffer.from(audioB64, 'base64');
    } else {
      console.error('[tts/synth] no audio:', JSON.stringify(result).slice(0, 200));
      return res.status(502).json({ success: false, error: '未获取到音频' });
    }
    console.log('[tts/synth] ok bytes=' + audioBuffer.length);
    res.json({ success: true, audioBase64: audioBuffer.toString('base64'), contentType: contentType, duration: duration });
  } catch (e) {
    console.error('[tts/synth] fail:', e && e.message);
    res.status(502).json({ success: false, error: e && e.message ? e.message : String(e) });
  }
});

app.get('/api/tts/proxy', authenticate, async (req, res) => {
  try {
    const target = req.query.url;
    if (!target) return res.status(400).json({ success: false, error: 'missing url' });
    let host;
    try { host = new URL(target).hostname; } catch (e) { return res.status(400).json({ success: false, error: 'bad url' }); }
    if (!/aliyuncs\.com$/.test(host)) return res.status(403).json({ success: false, error: 'url not allowed' });
    const audio = await fetchRemoteAudio(target);
    res.setHeader('Content-Type', audio.contentType);
    res.setHeader('Content-Length', audio.buffer.length);
    res.send(audio.buffer);
  } catch (e) {
    console.error('[tts/proxy] fail:', e && e.message);
    res.status(502).json({ success: false, error: e && e.message ? e.message : String(e) });
  }
});
