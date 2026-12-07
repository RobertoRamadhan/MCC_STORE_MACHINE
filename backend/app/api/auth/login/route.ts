/**
 * POST /api/auth/login  —  login admin / supervisor / TL.
 *
 * Menangani login admin, supervisor, dan team leader.
 *   1. Cek nama pengguna dan password pada tabel Users untuk akun aktif.
 * Format jawaban sama: 200 { success, token, user } · 400/401/500 { success:false, message }
 *
 * Karena berada di dalam website, halaman admin cukup memanggil '/api/auth/login'
 * dan login jalan dari laptop mana pun di jaringan.
 */
import { NextRequest, NextResponse } from 'next/server';
const { sql, getDbConfig } = require('@/src/config/db.js');

// Pool sendiri (tidak memakai pool global mssql) supaya tidak bentrok dengan API lain.
let poolPromise: Promise<any> | null = null;
function getPool() {
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool(getDbConfig()).connect().catch((e: any) => {
      poolPromise = null;
      throw e;
    });
  }
  return poolPromise as Promise<any>;
}

async function findUser(username: string, password: string) {
  const pool = await getPool();
  const r = await pool.request()
    .input('u', username)
    .input('p', password)
    .query(`SELECT TOP 2 id, nama, employee_id, role FROM Users
            WHERE LTRIM(RTRIM(nama)) = @u AND password_hash = @p AND is_active = 1
              AND role IN ('admin','supervisor','TL')`);
  if (r.recordset.length !== 1) {
    return { user: null, ambiguous: r.recordset.length > 1 };
  }

  const row = r.recordset[0];
  return {
    user: {
      id: row.id, username: row.employee_id, nama: row.nama, role: row.role,
      permissions: row.role === 'admin' ? ['all'] : [], mesin: '',
    },
    ambiguous: false,
  };
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const { username, password } = body || {};
    if (!username || !password) {
      return NextResponse.json({ success: false, message: 'Nama pengguna dan password wajib diisi!' }, { status: 400 });
    }

    const { user, ambiguous } = await findUser(String(username).trim(), String(password));
    if (ambiguous) {
      return NextResponse.json(
        { success: false, message: 'Nama dan password ini cocok dengan lebih dari satu akun. Hubungi admin.' },
        { status: 409 }
      );
    }
    if (!user) {
      return NextResponse.json({ success: false, message: 'Nama pengguna atau password salah!' }, { status: 401 });
    }

    const token = Buffer.from(JSON.stringify(user)).toString('base64');
    return NextResponse.json({ success: true, token, user });
  } catch (e: any) {
    console.error('[AUTH] ERROR', e?.message);
    return NextResponse.json({ success: false, message: 'Login error: ' + (e?.message || 'unknown') }, { status: 500 });
  }
}