const CHAT_ROOMS = [
  { slug: 'bep-phuc-vu', name: 'Bếp & Phục vụ' },
  { slug: 'thu-ngan-quan-ly', name: 'Thu ngân & Quản lý' }
];

async function ensureChatRooms(prisma) {
  for (const room of CHAT_ROOMS) {
    await prisma.chatRoom.upsert({
      where: { slug: room.slug },
      create: { slug: room.slug, name: room.name },
      update: {}
    });
  }
}

module.exports = { CHAT_ROOMS, ensureChatRooms };
