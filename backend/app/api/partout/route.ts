import { NextRequest, NextResponse } from 'next/server';
const { sql, getDbConfig } = require('@/src/config/db.js');
import { adaTabelJatah, selaraskanPart } from '../_lib/jatah';
import { kunciStok, tetapkanStok } from '../_lib/stok';

/* =====================================================================
   Part Out
   GET  /api/partout            -> riwayat Part Out (200 terbaru)
   POST /api/partout            -> Part Out manual oleh admin yang memverifikasi ulang password
        { spare_part_id, jumlah, nomor_wo?, mesin_area?, keterangan, jenis?, admin_nama, admin_password }
        - Alasan (keterangan) wajib, jumlah tidak boleh melebihi stok.
        - Kalau tidak ada teknisi, transaksi dicatat atas nama admin yang login.
        - Stok dan riwayat disimpan dalam satu transaksi (dulu riwayat tetap tersimpan walau stok tidak berkurang).
   ===================================================================== */

export async function GET() {
  try {
    const pool = await sql.connect(getDbConfig());
    const result = await pool.request().query(`
      SELECT TOP 200
        po.id, po.spare_part_id, sp.nama_part, po.jumlah_keluar, po.nomor_wo, po.mesin_area,
        po.teknisi_id, po.keterangan, po.tanggal_keluar, t.nama AS teknisi_nama
      FROM PartOut po
      LEFT JOIN SpareParts sp ON sp.id = po.spare_part_id
      LEFT JOIN Users t ON t.id = po.teknisi_id
      ORDER BY po.tanggal_keluar DESC
    `);
    return NextResponse.json({ success: true, data: result.recordset });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  let trx: any = null;
  try {
    const b = await req.json();
    const qty = Number(b.jumlah);
    const alasan = String(b.keterangan ?? '').trim();
    const jenis = String(b.jenis ?? '').trim();
    if (!Number.isSafeInteger(qty) || qty <= 0) return NextResponse.json({ success: false, error: 'Jumlah harus berupa bilangan bulat lebih dari 0' }, { status: 400 });
    if (!alasan) return NextResponse.json({ success: false, error: 'Alasan / keterangan wajib diisi supaya tercatat di kartu stok' }, { status: 400 });
    const adminNama = String(b.admin_nama ?? '').trim();
    const adminPassword = String(b.admin_password ?? '');
    if (!adminNama || !adminPassword) return NextResponse.json({ success: false, error: 'Verifikasi password akun admin wajib diisi untuk Part OUT manual' }, { status: 401 });
    if (Number(b.teknisi_id)) return NextResponse.json({ success: false, error: 'Part OUT manual hanya dapat dicatat oleh akun admin yang terverifikasi' }, { status: 400 });
    const partId = Number(b.spare_part_id);
    if (!Number.isSafeInteger(partId) || partId <= 0) return NextResponse.json({ success: false, error: 'Scan barcode Part ID untuk memilih spare part' }, { status: 400 });

    const pool = await sql.connect(getDbConfig());
    const admins = (await pool.request()
      .input('n', sql.VarChar(100), adminNama)
      .input('p', sql.VarChar(255), adminPassword)
      .query(`SELECT TOP 2 id, nama FROM Users
              WHERE LTRIM(RTRIM(nama)) = @n AND password_hash = @p
                AND role = 'admin' AND ISNULL(is_active,1) = 1`)).recordset;
    if (admins.length > 1) return NextResponse.json({ success: false, error: 'Akun admin tidak unik. Hubungi administrator.' }, { status: 409 });
    const admin = admins[0];
    if (!admin) return NextResponse.json({ success: false, error: 'Password salah atau akun bukan admin aktif.' }, { status: 401 });

    const part = (await pool.request()
      .input('id', sql.Int, partId)
      .query(`SELECT id, nama_part, ISNULL(stok_saat_ini,0) AS stok FROM SpareParts WHERE id=@id`)).recordset[0];
    if (!part) return NextResponse.json({ success: false, error: 'Part ID tidak ditemukan di master data' }, { status: 400 });
    const ket = (`[${jenis || 'Manual'} · oleh ${admin.nama}] ${alasan}`).slice(0, 200);

    trx = new sql.Transaction(pool);
    await trx.begin();
    const rqS = () => new sql.Request(trx);
    const stokSebelum = await kunciStok(rqS, part.id);
    if (stokSebelum < qty) {
      await trx.rollback(); trx = null;
      return NextResponse.json({ success: false, error: `Stok ${part.nama_part} hanya ${stokSebelum}. Jumlah tidak boleh melebihi stok.` }, { status: 400 });
    }
    await new sql.Request(trx)
      .input('pid', sql.Int, part.id).input('qty', sql.Int, qty)
      .input('wo', sql.VarChar(50), b.nomor_wo ? String(b.nomor_wo).slice(0, 50) : null)
      .input('area', sql.VarChar(100), b.mesin_area ? String(b.mesin_area).slice(0, 100) : null)
      .input('tid', sql.Int, admin.id).input('ket', sql.VarChar(255), ket)
      .query(`INSERT INTO PartOut (spare_part_id, jumlah_keluar, nomor_wo, mesin_area, teknisi_id, keterangan, tanggal_keluar)
              VALUES (@pid, @qty, @wo, @area, @tid, @ket, GETDATE())`);
    // Stok akhir = stok sebelum - jumlah (tepat 1x, walaupun database punya trigger stok)
    await tetapkanStok(rqS, part.id, stokSebelum, -qty);
    // Part dipakai banyak mesin (migrasi 18): jatah diselaraskan dengan stok baru
    const rqT = () => new sql.Request(trx);
    if (await adaTabelJatah(rqT)) await selaraskanPart(rqT, part.id);
    await trx.commit(); trx = null;

    const stokBaru = stokSebelum - qty;
    return NextResponse.json({ success: true, message: `Part OUT ${part.nama_part} -${qty} pcs tercatat. Stok sekarang ${stokBaru}.`, stok_baru: stokBaru });
  } catch (err: any) {
    if (trx) { try { await trx.rollback(); } catch { /* sudah batal */ } }
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
