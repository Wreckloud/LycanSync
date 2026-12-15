const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { dirname, join } = require('node:path');

// 在设置所在目录独占创建，写完再替换，失败时只清理本次创建的文件。
async function writeSettings(file, content, io = fs) {
  const directory = dirname(file);
  await io.mkdir(directory, { recursive: true });
  const temporary = join(directory, `.settings-${randomUUID()}.tmp`);
  const handle = await io.open(temporary, 'wx');
  try {
    try { await handle.writeFile(content, 'utf8'); }
    finally { await handle.close(); }
    await io.rename(temporary, file);
  } catch (error) {
    try { await io.unlink(temporary); }
    catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') console.warn('未能清理设置临时文件', cleanupError.code);
    }
    throw error;
  }
}

module.exports = { writeSettings };
