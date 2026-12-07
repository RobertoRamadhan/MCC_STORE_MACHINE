import { NextRequest, NextResponse } from 'next/server';
const { sql, getDbConfig } = require('@/src/config/db.js');
import { adaTabelJatah, muatBaris, selaraskan, potong, tulisJatah, cariMesinPengambil } from '../_lib/jatah';
import { kunciStok, tetapkanStok } from '../_lib/stok';

export async function PUT(req: NextRequest) {
  let transaction: any = null;
  try {
    const body = await req.json();
    const requestId = Number(body.request_id ?? body.id ?? 0);
    const statusValue = String(body.status ?? body.verifikasi ?? '').trim().toLowerCase();
    const catatan = String(body.catatan ?? body.catatan_tolak ?? '').trim();
    const fotoVerifikasi = String(body.foto_verifikasi ?? body.foto_base64 ?? '').trim();

    if (!Number.isSafeInteger(requestId) || requestId <= 0 || !statusValue) {
      return NextResponse.json({ success: false, error: 'request_id dan status verifikasi wajib diisi' }, { status: 400 });
    }

    const normalizedStatus =
      statusValue === 'sesuai' || statusValue === 'done' || statusValue === 'approved' || statusValue === 'verified'
        ? 'Approved'
        : statusValue === 'tidak' || statusValue === 'tidak sesuai' || statusValue === 'mismatch' || statusValue === 'rejected' || statusValue === 'reject'
          ? 'Rejected'
          : null;
    if (!normalizedStatus) {
      return NextResponse.json({ success: false, error: 'Status verifikasi harus sesuai atau tidak sesuai.' }, { status: 400 });
    }
    if (fotoVerifikasi && !fotoVerifikasi.startsWith('data:image/')) {
      return NextResponse.json({ success: false, error: 'Foto verifikasi harus berupa data URL gambar.' }, { status: 400 });
    }

    const pool = await sql.connect(getDbConfig());
    transaction = new sql.Transaction(pool);
    await transaction.begin();
    const rq = () => new sql.Request(transaction);

    const requestRes = await rq()
      .input('id', sql.Int, requestId)
      .query(`SELECT TOP 1 * FROM PartOutRequests WITH (UPDLOCK, ROWLOCK) WHERE id = @id`);

    const request = requestRes.recordset[0];
    if (!request) {
      await transaction.rollback();
      transaction = null;
      return NextResponse.json({ success: false, error: 'Request tidak ditemukan' }, { status: 404 });
    }

    let catatanStok = '';
    let catatanPinjam = '';
    if (normalizedStatus === 'Approved') {
      const partOutRes = await rq()
        .input('rid', sql.Int, requestId)
        .query(`SELECT TOP 1 id FROM PartOut WITH (UPDLOCK, HOLDLOCK) WHERE request_id = @rid`);
      // Stok request baru sudah dikurangi saat Store scan dan konfirmasi.
      // Request lama tanpa transaksi Part OUT tetap memakai proses pengurangan sebelumnya.
      if (!partOutRes.recordset.length) {
        const jumlah = Number(request.jumlah ?? 1);
        if (!Number.isSafeInteger(jumlah) || jumlah <= 0) {
          await transaction.rollback();
          transaction = null;
          return NextResponse.json({ success: false, error: 'Jumlah request tidak valid; stok tidak diubah.' }, { status: 409 });
        }

        const partId = Number(request.spare_part_id);
        const partRes = partId > 0
          ? await rq()
              .input('pid', sql.Int, partId)
              .query(`SELECT TOP 1 id, nama_part FROM SpareParts WITH (UPDLOCK, ROWLOCK) WHERE id = @pid`)
          : await rq()
              .input('nama', sql.NVarChar, request.part_nama)
              .query(`SELECT TOP 2 id, nama_part FROM SpareParts WITH (UPDLOCK, ROWLOCK)
                      WHERE LOWER(LTRIM(RTRIM(nama_part))) = LOWER(LTRIM(RTRIM(@nama)))`);
        if (partRes.recordset.length !== 1) {
          await transaction.rollback();
          transaction = null;
          return NextResponse.json({
            success: false,
            error: partRes.recordset.length
              ? 'Nama part pada request tidak unik; hubungkan request ke master part terlebih dahulu.'
              : 'Part pada request tidak ditemukan; stok tidak diubah.',
          }, { status: 409 });
        }

        const part = partRes.recordset[0];
        const stokAwal = await kunciStok(rq, part.id);

        if (await adaTabelJatah(rq)) {
          const rows = await muatBaris(rq, part.id);
          if (rows.length >= 2) {
            const awal = selaraskan(rows, stokAwal);
            const pengambil = await cariMesinPengambil(rq, request.mesin_id, request.mesin_area);
            const hasil = potong(rows, awal, pengambil, Math.min(jumlah, stokAwal));
            await tulisJatah(rq, part.id, rows, hasil.jatah);
            if (pengambil != null) {
              for (const pj of hasil.pinjam) {
                await rq().input('rid', sql.Int, requestId).input('pid', sql.Int, part.id)
                  .input('ke', sql.Int, pengambil).input('dari', sql.Int, pj.dari).input('qty', sql.Int, pj.qty)
                  .input('tid', sql.Int, request.teknisi_id || null).input('tn', sql.NVarChar(100), request.teknisi_nama || null)
                  .input('area', sql.NVarChar(100), String(request.mesin_area || '').slice(0, 100) || null)
                  .query(`INSERT INTO PinjamJatah (request_id, spare_part_id, ke_mesin_id, dari_mesin_id, qty, teknisi_id, teknisi_nama, mesin_area)
                          VALUES (@rid, @pid, @ke, @dari, @qty, @tid, @tn, @area)`);
              }
              if (hasil.pinjam.length) {
                catatanPinjam = ` Diambil dari jatah mesin lain: ${hasil.pinjam.map(p => `${rows.find(r => r.mesin_jenis_id === p.dari)?.nama} ${p.qty}`).join(', ')} (tercatat di riwayat).`;
              }
            }
          }
        }

        if (stokAwal < jumlah) {
          catatanStok = `Stok sistem ${stokAwal}, keluar ${jumlah}: stok dibuat 0, cek fisik (stock opname).`;
          console.warn('[request-verifikasi]', requestId, catatanStok);
        }

        await rq()
          .input('pid', sql.Int, part.id)
          .input('qty', sql.Int, jumlah)
          .input('wo', sql.VarChar, request.nomor_wo || null)
          .input('area', sql.VarChar, request.mesin_area || null)
          .input('tid', sql.Int, request.teknisi_id || null)
          .input('rid', sql.Int, requestId)
          .query(`
            INSERT INTO PartOut (spare_part_id, admin_id, jumlah_keluar, nomor_wo, mesin_area, teknisi_id, request_id, tanggal_keluar)
            VALUES (@pid, 1, @qty, @wo, @area, @tid, @rid, GETDATE())
          `);
        await tetapkanStok(rq, part.id, stokAwal, -jumlah);
      }
    }

    await rq()
      .input('id', sql.Int, requestId)
      .input('status', sql.NVarChar(20), normalizedStatus)
      .input('alasan', sql.NVarChar(100), ('Verifikasi tidak sesuai' + (catatan ? `: ${catatan}` : '')).slice(0, 100))
      .query(`
        UPDATE PartOutRequests SET
          status       = @status,
          approved_at  = CASE WHEN @status = 'Approved' AND approved_at IS NULL THEN GETDATE() ELSE approved_at END,
          alasan_tolak = CASE WHEN @status = 'Rejected' AND alasan_tolak IS NULL THEN @alasan ELSE alasan_tolak END
        WHERE id = @id
      `);

    if (fotoVerifikasi && fotoVerifikasi.startsWith('data:image/')) {
      await rq()
        .input('request_id', sql.Int, requestId)
        .input('tipe_foto', sql.NVarChar(20), 'verifikasi')
        .input('foto_base64', sql.NText, fotoVerifikasi)
        .input('catatan', sql.NVarChar(sql.MAX), catatan || null)
        .input('uploaded_by', sql.NVarChar(100), request.teknisi_nama || 'Teknisi')
        .query(`
          INSERT INTO RequestFoto (request_id, tipe_foto, foto_base64, catatan, uploaded_by)
          VALUES (@request_id, @tipe_foto, @foto_base64, @catatan, @uploaded_by)
        `);
    }

    await transaction.commit();
    transaction = null;
    return NextResponse.json({
      success: true,
      message: normalizedStatus === 'Approved'
        ? '✅ Verifikasi sesuai, request berhasil diselesaikan.' + (catatanStok ? ` (${catatanStok})` : '') + catatanPinjam
        : '⚠️ Verifikasi mismatch tercatat, data foto tersimpan di dokumentasi.',
      status: normalizedStatus,
    });
  } catch (err: any) {
    if (transaction) {
      try { await transaction.rollback(); } catch { /* transaksi sudah dibatalkan */ }
    }
    console.error('[request-verifikasi]', err);
    return NextResponse.json({ success: false, error: err.message || 'Gagal menyimpan verifikasi' }, { status: 500 });
  }
}
