import {dbConfigured} from '../src/config/env.js';
import {dbTransaction,closePool} from '../src/database/pool.js';

async function run(){
  if(!dbConfigured)throw new Error('DATABASE_NOT_CONFIGURED');
  const result=await dbTransaction(async(connection)=>{
    const [scheduled]:any=await connection.execute("SELECT id FROM marketing_campaigns WHERE status='scheduled' AND automatic_activation=TRUE AND start_at IS NOT NULL AND start_at<=UTC_TIMESTAMP() AND (end_at IS NULL OR end_at>UTC_TIMESTAMP()) FOR UPDATE");
    if(scheduled.length)await connection.execute("UPDATE marketing_campaigns SET status='active' WHERE status='scheduled' AND automatic_activation=TRUE AND start_at IS NOT NULL AND start_at<=UTC_TIMESTAMP() AND (end_at IS NULL OR end_at>UTC_TIMESTAMP())");
    const [expired]:any=await connection.execute("SELECT id FROM marketing_campaigns WHERE status IN ('scheduled','active','paused') AND automatic_expiration=TRUE AND end_at IS NOT NULL AND end_at<=UTC_TIMESTAMP() FOR UPDATE");
    if(expired.length)await connection.execute("UPDATE marketing_campaigns SET status='expired' WHERE status IN ('scheduled','active','paused') AND automatic_expiration=TRUE AND end_at IS NOT NULL AND end_at<=UTC_TIMESTAMP()");
    return {activated:scheduled.length,expired:expired.length};
  });
  console.log(JSON.stringify({ok:true,...result}));
}

run().catch(error=>{console.error(JSON.stringify({ok:false,error:error instanceof Error?error.message:'MARKETING_JOB_FAILED'}));process.exitCode=1}).finally(()=>closePool().catch(()=>{}));
