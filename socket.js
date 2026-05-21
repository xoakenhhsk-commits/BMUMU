const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const prisma = require('./prisma');

let io;
// Lưu trữ danh sách socket đang hoạt động: userId -> socketId
const userSockets = new Map();

// Hàm gọi callback an toàn để tránh sập app
function safeCallback(cb, data) {
  if (typeof cb === 'function') {
    try {
      cb(data);
    } catch (err) {
      console.error('Lỗi khi gọi callback socket:', err);
    }
  }
}

function initSocket(server) {
  io = new Server(server, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST']
    }
  });

  // Middleware xác thực socket bằng JWT
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth.token || socket.handshake.query.token;
      if (!token) {
        return next(new Error('Chưa cung cấp mã xác thực (Token)'));
      }

      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      // Tìm kiếm user trong database
      const user = await prisma.user.findUnique({
        where: { id: decoded.id }
      });

      if (!user) {
        return next(new Error('Người dùng không tồn tại'));
      }

      socket.user = user;
      next();
    } catch (err) {
      return next(new Error('Token không hợp lệ'));
    }
  });

  io.on('connection', async (socket) => {
    const userId = socket.user.id;
    userSockets.set(userId, socket.id);
    console.log(`User connected: ${socket.user.username} (${socket.id})`);

    // 1. Cập nhật trạng thái sang "online" trong DB
    await prisma.user.update({
      where: { id: userId },
      data: { status: 'online' }
    });

    // Tham gia phòng cá nhân của chính mình (để nhận các thông báo/tin nhắn riêng)
    socket.join(userId);

    // Tham gia tất cả các phòng nhóm mà người dùng này là thành viên
    const memberships = await prisma.groupMember.findMany({
      where: { userId: userId },
      select: { groupId: true }
    });
    memberships.forEach(member => {
      socket.join(member.groupId);
    });

    // Phát sự kiện online cho tất cả bạn bè đang online
    notifyFriendsStatus(userId, 'online');

      // 2. Gửi tin nhắn cá nhân (Direct Message)
    socket.on('send_direct_message', async (data, callback) => {
      try {
        const { receiverId, content, fileUrl, fileType, replyToId } = data;

        if (!receiverId) {
          return safeCallback(callback, { error: 'Thiếu người nhận' });
        }

        // Kiểm tra mối quan hệ bạn bè đã được ACCEPTED chưa
        const friendship = await prisma.friendship.findFirst({
          where: {
            OR: [
              { senderId: userId, receiverId: receiverId, status: 'ACCEPTED' },
              { senderId: receiverId, receiverId: userId, status: 'ACCEPTED' }
            ]
          }
        });

        if (!friendship) {
          return safeCallback(callback, { error: 'Hai người phải là bạn bè mới có thể nhắn tin!' });
        }

        // Lưu tin nhắn vào DB
        const savedMessage = await prisma.message.create({
          data: {
            senderId: userId,
            receiverId: receiverId,
            content: content || '',
            fileUrl: fileUrl || null,
            fileType: fileType || 'TEXT',
            replyToId: replyToId || null
          },
          include: {
            sender: {
              select: { id: true, username: true, fullName: true, avatarUrl: true }
            },
            replyTo: true,
            reactions: true
          }
        });

        // Gửi realtime cho người nhận và chính mình
        io.to(receiverId).emit('receive_message', savedMessage);
        io.to(userId).emit('receive_message', savedMessage);

        safeCallback(callback, { success: true, message: savedMessage });
      } catch (err) {
        console.error(err);
        safeCallback(callback, { error: 'Lỗi gửi tin nhắn' });
      }
    });

    // 3. Gửi tin nhắn nhóm (Group Message)
    socket.on('send_group_message', async (data, callback) => {
      try {
        const { groupId, content, fileUrl, fileType, replyToId } = data;

        if (!groupId) {
          return safeCallback(callback, { error: 'Thiếu nhóm chat' });
        }

        // Kiểm tra xem user có phải là thành viên nhóm không
        const isMember = await prisma.groupMember.findUnique({
          where: {
            groupId_userId: {
              groupId: groupId,
              userId: userId
            }
          }
        });

        if (!isMember) {
          return safeCallback(callback, { error: 'Bạn không phải là thành viên nhóm này' });
        }

        // Lưu tin nhắn vào DB
        const savedMessage = await prisma.message.create({
          data: {
            senderId: userId,
            groupId: groupId,
            content: content || '',
            fileUrl: fileUrl || null,
            fileType: fileType || 'TEXT',
            replyToId: replyToId || null
          },
          include: {
            sender: {
              select: { id: true, username: true, fullName: true, avatarUrl: true }
            },
            replyTo: true,
            reactions: true
          }
        });

        // Phát cho tất cả thành viên trong nhóm (gồm cả người gửi)
        io.to(groupId).emit('receive_message', savedMessage);

        safeCallback(callback, { success: true, message: savedMessage });
      } catch (err) {
        console.error(err);
        safeCallback(callback, { error: 'Lỗi gửi tin nhắn nhóm' });
      }
    });

    // 4. Sự kiện gõ bàn phím (Typing Indicator)
    socket.on('typing', (data) => {
      const { receiverId, groupId, isTyping } = data;
      if (groupId) {
        socket.to(groupId).emit('user_typing', {
          userId,
          username: socket.user.username,
          fullName: socket.user.fullName,
          groupId,
          isTyping
        });
      } else if (receiverId) {
        io.to(receiverId).emit('user_typing', {
          userId,
          username: socket.user.username,
          fullName: socket.user.fullName,
          isTyping
        });
      }
    });

    // 5. Thả cảm xúc tin nhắn (React)
    socket.on('react_message', async (data, callback) => {
      try {
        const { messageId, emoji } = data; // emoji: "like", "dislike", "laugh"
        if (!messageId || !emoji) return safeCallback(callback, { error: 'Thiếu thông tin thả cảm xúc' });

        // Upsert reaction (nếu đã thả rồi thì cập nhật thành emoji mới, nếu chưa thì tạo mới)
        const reaction = await prisma.reaction.upsert({
          where: {
            messageId_userId: {
              messageId,
              userId
            }
          },
          update: { emoji },
          create: {
            messageId,
            userId,
            emoji
          }
        });

        // Tìm tin nhắn để lấy receiverId/groupId broadcast
        const msg = await prisma.message.findUnique({
          where: { id: messageId },
          select: { receiverId: true, groupId: true, senderId: true }
        });

        if (msg) {
          const emitData = { messageId, reaction };
          if (msg.groupId) {
            io.to(msg.groupId).emit('message_reacted', emitData);
          } else {
            // Gửi cho cả người gửi và người nhận
            io.to(msg.senderId).emit('message_reacted', emitData);
            if (msg.receiverId && msg.receiverId !== msg.senderId) {
              io.to(msg.receiverId).emit('message_reacted', emitData);
            }
          }
        }
        safeCallback(callback, { success: true, reaction });
      } catch (err) {
        console.error('Lỗi react:', err);
        safeCallback(callback, { error: 'Lỗi thả cảm xúc' });
      }
    });

    // 6. Thu hồi tin nhắn (Delete/Unsend)
    socket.on('delete_message', async (data, callback) => {
      try {
        const { messageId } = data;
        if (!messageId) return safeCallback(callback, { error: 'Thiếu messageId' });

        // Tìm tin nhắn để kiểm tra quyền (chỉ người gửi mới được thu hồi)
        const msg = await prisma.message.findUnique({
          where: { id: messageId }
        });

        if (!msg) return safeCallback(callback, { error: 'Không tìm thấy tin nhắn' });
        if (msg.senderId !== userId) return safeCallback(callback, { error: 'Bạn chỉ có thể thu hồi tin nhắn của mình!' });

        // Đánh dấu isDeleted
        const updatedMsg = await prisma.message.update({
          where: { id: messageId },
          data: { isDeleted: true, content: null, fileUrl: null, fileType: null } // Xoá nội dung luôn
        });

        const emitData = { messageId: updatedMsg.id, isDeleted: true };
        if (msg.groupId) {
          io.to(msg.groupId).emit('message_deleted', emitData);
        } else {
          io.to(msg.senderId).emit('message_deleted', emitData);
          if (msg.receiverId && msg.receiverId !== msg.senderId) {
            io.to(msg.receiverId).emit('message_deleted', emitData);
          }
        }
        safeCallback(callback, { success: true, messageId: updatedMsg.id });
      } catch (err) {
        console.error('Lỗi xóa tin nhắn:', err);
        safeCallback(callback, { error: 'Lỗi thu hồi tin nhắn' });
      }
    });

    // 7. Ngắt kết nối
    socket.on('disconnect', async () => {
      console.log(`User disconnected: ${socket.user.username}`);
      userSockets.delete(userId);

      // Cập nhật trạng thái "offline" trong DB
      await prisma.user.update({
        where: { id: userId },
        data: { status: 'offline' }
      });

      // Báo cho bạn bè trạng thái offline
      notifyFriendsStatus(userId, 'offline');
    });
  });

  return io;
}

// Hàm thông báo trạng thái online/offline cho bạn bè
async function notifyFriendsStatus(userId, status) {
  try {
    const friends = await prisma.friendship.findMany({
      where: {
        status: 'ACCEPTED',
        OR: [
          { senderId: userId },
          { receiverId: userId }
        ]
      }
    });

    friends.forEach(f => {
      const friendId = f.senderId === userId ? f.receiverId : f.senderId;
      io.to(friendId).emit('friend_status_change', {
        userId: userId,
        status: status
      });
    });
  } catch (err) {
    console.error('Lỗi khi cập nhật trạng thái bạn bè:', err);
  }
}

// Các hàm helper để điều phối socket bên ngoài file này
function getIo() {
  return io;
}

function getUserSocketId(userId) {
  return userSockets.get(userId);
}

module.exports = {
  initSocket,
  getIo,
  getUserSocketId
};
