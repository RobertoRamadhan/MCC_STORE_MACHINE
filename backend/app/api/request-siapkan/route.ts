import { NextRequest, NextResponse } from 'next/server';
const { sql, getDbConfig } = require('@/src/config/db.js');
import { adaTabelJatah, selaraskanPart } from '../_lib/jatah';
import { kunciStok, tetapkanStok } from '../_lib/stok';

const namaNormal = (value: unknown) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

export async function PUT(req: NextRequest) {
  let transaction: any = null;
  try {
    const body = await req.json();
    const requestId = Number(body.request_id ?? body.id);
    const scannedPartId = Number(body.scanned_part_id);
    const jumlahDisiapkan = Number(body.jumlah_disiapkan);
    const fotoBase64 = String(body.foto_base64 ?? '').trim();
    const catatan = String(body.catatan ?? '').trim();
    const uploadedBy = String(body.uploaded_by ?? 'Store').trim().slice(0, 100) || 'Store';

    if (!Number.isSafeInteger(requestId) || requestId <= 0 ||
        !Number.isSafeInteger(scannedPartId) || scannedPartId <= 0 ||
        !Number.isSafeInteger(jumlahDisiapkan) || jumlahDisiapkan <= 0) {
      return NextResponse.json({ success: false, error: 'Request ID, hasil scan Part ID, dan jumlah barang wajib valid.' }, { status: 400 });
    }
    if (fotoBase64 && !fotoBase64.startsWith('data:image/')) {
      return NextResponse.json({ success: false, error: 'Foto dokumentasi harus berupa data URL image.' }, { status: 400 });
    }

    const pool = await sql.connect(getDbConfig());
    transaction = new sql.Transaction(pool);
    await transaction.begin();

    const rq = () => new sql.Request(transaction);
    const requestRes = await rq().input('id', sql.Int, requestId).query(`
      SELECT TOP 1 id, spare_part_id, part_nama, jumlah, status, nomor_wo, mesin_area, teknisi_id
      FROM PartOutRequests WITH (UPDLOCK, ROWLOCK)
      WHERE id = @id
    `);
    const request = requestRes.recordset[0];
    if (!request) {
      await transaction.rollback(); transaction = null;
      return NextResponse.json({ success: false, error: 'Request tidak ditemukan.' }, { status: 404 });
    }
    if (String(request.status).toLowerCase() !== 'pending') {
      await transaction.rollback(); transaction = null;
      return NextResponse.json({ success: false, error: 'Request ini sudah diproses. Muat ulang daftar request.' }, { status: 409 });
    }
    const jumlahDiminta = Number(request.jumlah);
    if (!Number.isSafeInteger(jumlahDiminta) || jumlahDiminta <= 0 || jumlahDisiapkan > jumlahDiminta) {
      await transaction.rollback(); transaction = null;
      return NextResponse.json({ success: false, error: `Jumlah yang disiapkan harus antara 1 dan ${jumlahDiminta || 0}.` }, { status: 400 });
    }

    const partRes = await rq().input('pid', sql.Int, scannedPartId).query(`
      SELECT TOP 1 id, nama_part, ISNULL(is_active, 1) AS aktif
      FROM SpareParts WITH (UPDLOCK, ROWLOCK)
      WHERE id = @pid
    `);
    const part = partRes.recordset[0];
    if (!part || !part.aktif) {
      await transaction.rollback(); transaction = null;
      return NextResponse.json({ success: false, error: 'Part ID hasil scan tidak ditemukan atau sudah tidak aktif.' }, { status: 404 });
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
        return NextResponse.json({ success: false, error: 'Part pada request belum terhubung secara unik ke master data. Hubungkan part terlebih dahulu sebelum scan.' }, { status: 409 });
      }
    }

    const existingOut = await rq().input('rid', sql.Int, requestId).query(`
      SELECT TOP 1 id FROM PartOut WHERE request_id = @rid
    `);
    if (existingOut.recordset.length) {
      await transaction.rollback(); transaction = null;
      return NextResponse.json({ success: false, error: 'Riwayat Part OUT sudah tercatat untuk request ini. Stok tidak dikurangi ulang.' }, { status: 409 });
    }

    const stokSebelum = await kunciStok(rq, scannedPartId);
    if (jumlahDisiapkan > stokSebelum) {
      await transaction.rollback(); transaction = null;
      return NextResponse.json({ success: false, error: `Stok ${part.nama_part} hanya ${stokSebelum}; jumlah yang disiapkan ${jumlahDisiapkan}.` }, { status: 409 });
    }

    await rq()
      .input('pid', sql.Int, scannedPartId)
      .input('qty', sql.Int, jumlahDisiapkan)
      .input('wo', sql.VarChar, request.nomor_wo || null)
      .input('area', sql.VarChar, request.mesin_area || null)
      .input('tid', sql.Int, request.teknisi_id || null)
      .input('rid', sql.Int, requestId)
      .query(`
        INSERT INTO PartOut (spare_part_id, admin_id, jumlah_keluar, nomor_wo, mesin_area, teknisi_id, request_id, tanggal_keluar)
        VALUES (@pid, 1, @qty, @wo, @area, @tid, @rid, GETDATE())
      `);

    const { stok: stokBaru } = await tetapkanStok(rq, scannedPartId, stokSebelum, -jumlahDisiapkan);

    if (fotoBase64) {
      await rq()
        .input('request_id', sql.Int, requestId)
        .input('tipe_foto', sql.NVarChar(20), 'siapkan')
        .input('foto_base64', sql.NText, fotoBase64)
        .input('catatan', sql.NText, catatan || null)
        .input('uploaded_by', sql.NVarChar(100), uploadedBy)
        .query(`
          INSERT INTO RequestFoto (request_id, tipe_foto, foto_base64, catatan, uploaded_by)
          VALUES (@request_id, @tipe_foto, @foto_base64, @catatan, @uploaded_by)
        `);
    }

    const updateRes = await rq().input('id', sql.Int, requestId).query(`
      UPDATE PartOutRequests
      SET status = 'Prepared',
          prepared_at = CASE WHEN prepared_at IS NULL THEN GETDATE() ELSE prepared_at END
      WHERE id = @id AND status = 'Pending'
    `);
    if (!updateRes.rowsAffected?.[0]) {
      throw new Error('Status request berubah saat diproses. Silakan muat ulang daftar request.');
    }

    const jatahR = () => new sql.Request(transaction);
    if (await adaTabelJatah(jatahR)) await selaraskanPart(jatahR, scannedPartId);

    await transaction.commit();
    transaction = null;
    return NextResponse.json({
      success: true,
      message: `${part.nama_part}: ${jumlahDisiapkan} pcs disiapkan; stok ${stokSebelum} → ${stokBaru}.`,
      data: { request_id: requestId, spare_part_id: scannedPartId, jumlah_disiapkan: jumlahDisiapkan, stok_saat_ini: stokBaru },
    });
  } catch (err: any) {
    if (transaction) {
      try { await transaction.rollback(); } catch { /* transaksi sudah dibatalkan */ }
    }
    console.error('[request-siapkan]', err);
    return NextResponse.json({ success: false, error: err?.message || 'Gagal menyiapkan request.' }, { status: 500 });
  }
}
