const CHAT_ROOMS = [
  { slug: 'general', name: 'Phòng chung' },
  { slug: 'kitchen', name: 'Phòng bếp' }
];

async function ensureChatRooms(prisma) {
  for (const room of CHAT_ROOMS) {
    await prisma.chatRoom.upsert({
      where: { slug: room.slug },
      create: room,
      update: {}
    });
  }
}

module.exports = { CHAT_ROOMS, ensureChatRooms };
