// Skill 中心文件树：D-103 切回窗口触发重扫的同时展开 Skill 里的子文件夹 → 照常列出内容，不报「latest SkillHub scan」。
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { acc, after, app, before, detach, go, node, test } from './desktop.mjs';

let page;
before(async () => { ({ page } = await app()); });
after(detach);

/** 不压缩的 zip（条目路径用 `/`；PowerShell 5 的 Compress-Archive 会写成 `\`）。 */
function storedZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(text, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

test(acc.case('D-103', 'Skill 详情页切回窗口的同时展开子文件夹 → 列出里面的文件，不报「latest SkillHub scan」'), async () => {
  const n = await node();
  const name = `acc-d103-${Date.now().toString(36)}`;
  const zip = storedZip({
    'SKILL.md': `---\nname: ${name}\ndescription: acc D-103 占位 Skill\n---\n\n# ${name}\n`,
    'references/acc-guide.md': '# acc guide\n',
  });
  await n.must('skill_install_package', { archive_base64: zip.toString('base64'), name });
  try {
    await go(page, `#/skillhub/local/skill/global/${name}`);
    const folder = page.getByRole('button', { name: 'references/', exact: true });
    await folder.waitFor({ timeout: 30_000 });
    // 同一段脚本里先触发窗口重新聚焦（Skill 中心会重扫），再点开文件夹：
    // 主进程按顺序先收到重扫、再收到展开，展开正好落在重扫进行中。
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'references/');
      window.dispatchEvent(new Event('focus'));
      row.click();
    });
    const child = page.getByRole('button', { name: 'acc-guide.md', exact: true });
    const denied = page.getByText('latest SkillHub scan');
    await Promise.race([
      child.waitFor({ timeout: 30_000 }),
      denied.waitFor({ timeout: 30_000 }).then(() => {}),
    ]);
    assert.equal(await denied.count(), 0, '展开文件夹不应报「path was not granted by this renderer\'s latest SkillHub scan」');
    assert.equal(await child.isVisible(), true, '展开 references/ 后应列出 acc-guide.md');
  } finally {
    await n.must('skill_uninstall', { name });
  }
});
