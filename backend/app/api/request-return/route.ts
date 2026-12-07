import { NextRequest, NextResponse } from 'next/server';
const { sql, getDbConfig } = require('@/src/config/db.js');
import { adaTabelJatah, selaraskanPart } from '../_lib/jatah';
import { kunciStok, tetapkanStok } from '../_lib/stok';

const namaNormal = (value: unknown) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

export async function POST(req: NextRequest) {
  let transaction: any = null;
  try {
    const body = await req.json();
    const requestId = Number(body.request_id);
    const scannedPartId = Number(body.scanned_part_id);
    const jumlahKembali = Number(body.jumlah_kembali);

    if (!Number.isSafeInteger(requestId) || requestId <= 0 ||
        !Number.isSafeInteger(scannedPartId) || scannedPartId <= 0 ||
        !Number.isSafeInteger(jumlahKembali) || jumlahKembali <= 0) {
      return NextResponse.json({ success: false, error: 'Request ID, hasil scan Part ID, dan jumlah barang kembali wajib valid.' }, { status: 400 });
    }

    const pool = await sql.connect(getDbConfig());
    transaction = new sql.Transaction(pool);
    await transaction.begin();

    const rq = () => new sql.Request(transaction);
    const requestRes = await rq().input('id', sql.Int, requestId).query(`
      SELECT TOP 1 id, spare_part_id, part_nama, status, alasan_tolak
      FROM PartOutRequests WITH (UPDLOCK, ROWLOCK)
      WHERE id = @id
    `);
    const request = requestRes.recordset[0];
    if (!request) {
      await transaction.rollback(); transaction = null;
      return NextResponse.json({ success: false, error: 'Request tidak ditemukan.' }, { status: 404 });
    }
    if (String(request.status).toLowerCase() !== 'rejected' || !/verifikasi/i.test(String(request.alasan_tolak || ''))) {
      await transaction.rollback(); transaction = null;
      return NextResponse.json({ success: false, error: 'Hanya barang yang ditolak teknisi yang dapat diproses sebagai pengembalian.' }, { status: 409 });
    }

    const partRes = await rq().input('pid', sql.Int, scannedPartId).query(`
      SELECT TOP 1 id, nama_part FROM SpareParts WITH (UPDLOCK, ROWLOCK) WHERE id = @pid
    `);
    const part = partRes.recordset[0];
    if (!part) {
      await transaction.rollback(); transaction = null;
      return NextResponse.json({ success: false, error: 'Part ID hasil scan tidak ditemukan.' }, { status: 404 });
    }
    if (request.spare_part_id) {
      if (Number(request.spare_part_id) !== scannedPartId) {
        await transaction.rollback(); transaction = null;
        return NextResponse.json({ success: false, error: `Barcode tidak cocok. Request meminta Part ID ${request.spare_part_id}, tetapi yang discan ${scannedPartId}. Stok tidak berubah.` }, { status: 409 });
      }
    } else {
      const nameRes = await rq().input('nama', sql.NVarChar, request.part_nama).query(`
        SELECT COUNT(1) AS jumlah
        FROM SpareParts
        WHERE LOWER(LTRIM(RTRIM(nama_part))) = LOWER(LTRIM(RTRIM(@nama)))
      `);
      if (Number(nameRes.recordset[0]?.jumlah) !== 1 || namaNormal(part.nama_part) !== namaNormal(request.part_nama)) {
        await transaction.rollback(); transaction = null;
        return NextResponse.json({ success: false, error: 'Part pada request belum terhubung secara unik ke master data.' }, { status: 409 });
      }
    }

    const requestRef = `REQRET-${requestId}`;
    const keluarRes = await rq()
      .input('rid', sql.Int, requestId)
      .input('pid', sql.Int, scannedPartId)
      .query(`SELECT ISNULL(SUM(jumlah_keluar), 0) AS jumlah FROM PartOut WHERE request_id = @rid AND spare_part_id = @pid`);
    const masukRes = await rq()
      .input('ref', sql.VarChar(40), requestRef)
      .input('pid', sql.Int, scannedPartId)
      .query(`SELECT ISNULL(SUM(jumlah_masuk), 0) AS jumlah FROM PartIn WHERE nomor_do = @ref AND spare_part_id = @pid`);
    const jumlahKeluar = Number(keluarRes.recordset[0]?.jumlah) || 0;
    const jumlahSudahKembali = Number(masukRes.recordset[0]?.jumlah) || 0;
    const sisaKembali = jumlahKeluar - jumlahSudahKembali;
    if (sisaKembali <= 0) {
      await transaction.rollback(); transaction = null;
      return NextResponse.json({ success: false, error: 'Tidak ada barang request ini yang masih menunggu dikembalikan.' }, { status: 409 });
    }
    if (jumlahKembali > sisaKembali) {
      await transaction.rollback(); transaction = null;
      return NextResponse.json({ success: false, error: `Jumlah yang belum kembali hanya ${sisaKembali} pcs.` }, { status: 409 });
    }

    const stokSebelum = await kunciStok(rq, scannedPartId);
    await rq()
      .input('pid', sql.Int, scannedPartId)
      .input('qty', sql.Int, jumlahKembali)
      .input('ref', sql.VarChar(40), requestRef)
      .input('catatan', sql.NVarChar(500), `Barang kembali dari teknisi setelah request ${requestId} ditolak; diterima dan dikonfirmasi Store.`)
      .query(`
        INSERT INTO PartIn (spare_part_id, supplier_id, admin_id, jumlah_masuk, nomor_do, kondisi, catatan, brand, tanggal_masuk)
        VALUES (@pid, 1, 1, @qty, @ref, 'Baik', @catatan, NULL, GETDATE())
      `);
    const { stok: stokBaru } = await tetapkanStok(rq, scannedPartId, stokSebelum, jumlahKembali);

    const jumlahKembaliTotal = jumlahSudahKembali + jumlahKembali;
    const statusBaru = jumlahKembaliTotal >= jumlahKeluar ? 'Returned' : 'Rejected';
    await rq()
      .input('id', sql.Int, requestId)
      .input('status', sql.NVarChar(20), statusBaru)
      .query(`UPDATE PartOutRequests SET status = @status WHERE id = @id AND status = 'Rejected'`);

    const jatahR = () => new sql.Request(transaction);
    if (await adaTabelJatah(jatahR)) await selaraskanPart(jatahR, scannedPartId);

    await transaction.commit();
    transaction = null;
    return NextResponse.json({
      success: true,
      message: `${part.nama_part}: ${jumlahKembali} pcs kembali ke Store; stok ${stokSebelum} → ${stokBaru}.`,
      data: { request_id: requestId, jumlah_dikembalikan: jumlahKembaliTotal, jumlah_belum_kembali: Math.max(0, jumlahKeluar - jumlahKembaliTotal), status: statusBaru, stok_saat_ini: stokBaru },
    });
  } catch (err: any) {
    if (transaction) {
      try { await transaction.rollback(); } catch { /* transaksi sudah dibatalkan */ }
    }
    console.error('[request-return]', err);
    return NextResponse.json({ success: false, error: err?.message || 'Gagal mencatat barang kembali.' }, { status: 500 });
  }
}
