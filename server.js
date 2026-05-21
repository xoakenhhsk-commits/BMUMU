const express = require('express');
const http = require('http');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

dotenv.config();

// Khởi tạo thư mục uploads nếu chưa tồn tại
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const app = express();
const server = http.createServer(app);

// Cấu hình Socket.io
const { initSocket } = require('./socket');
const io = initSocket(server);

// Middleware
app.use(cors({
  origin: '*', // Hỗ trợ mọi nguồn để dễ test local
  credentials: true
}));
app.use(express.json());

// Phục vụ tệp tĩnh (Ảnh/Video tải lên)
app.use('/uploads', express.static(uploadDir));

// Import Routes
const authRoutes = require('./routes/auth');
const friendsRoutes = require('./routes/friends');
const groupsRoutes = require('./routes/groups');
const messagesRoutes = require('./routes/messages');
const uploadRoutes = require('./routes/upload');

// Gắn Routes
app.use('/api/auth', authRoutes);
app.use('/api/friends', friendsRoutes);
app.use('/api/groups', groupsRoutes);
app.use('/api/messages', messagesRoutes);
app.use('/api/upload', uploadRoutes);

// Route mặc định kiểm tra health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', time: new Date() });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`Server đang chạy tại http://localhost:${PORT}`);
});
