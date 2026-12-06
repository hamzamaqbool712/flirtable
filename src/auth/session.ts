import crypto from 'node:crypto';
import type {Request,Response} from 'express';
import {dbQuery,dbTransaction} from '../database/pool.js';
import {dbConfigured,env} from '../config/env.js';

export type SessionUser={id:number;email:string|null;role:string;accountType:string;status:string;displayName:string|null;csrfToken:string};
const COOKIE='flirra_session';
const hash=(value:string)=>crypto.createHash('sha256').update(value).digest('hex');
const token=()=>crypto.randomBytes(32).toString('hex');
const localSessionToken=token();
const localCsrfToken=token();
export const localAdminEnabled=()=>env.NODE_ENV!=='production'&&env.DEMO_MODE;
export function issueLocalAdminSession(res:Response){res.cookie('flirra_local_admin',localSessionToken,cookieOptions());res.cookie('flirra_csrf',localCsrfToken,{...cookieOptions(7*24*60*60*1000),httpOnly:false});return localCsrfToken}
export function cookieOptions(maxAge=7*24*60*60*1000){return {httpOnly:true,sameSite:'lax' as const,secure:env.NODE_ENV==='production',path:'/',maxAge}};
export async function issueSession(userId:number,req:Request,res:Response){const raw=token(),csrf=token(),id=hash(raw);await dbQuery('DELETE FROM sessions WHERE user_id=? AND (expires_at < UTC_TIMESTAMP() OR revoked_at IS NOT NULL)',[userId]);await dbQuery('INSERT INTO sessions(id,user_id,token_hash,csrf_token,expires_at,user_agent,ip_address) VALUES(?,?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 7 DAY),?,?)',[id,userId,hash(raw),csrf,req.get('user-agent')?.slice(0,255)||null,req.ip]);res.cookie(COOKIE,raw,cookieOptions());res.cookie('flirra_csrf',csrf,{...cookieOptions(7*24*60*60*1000),httpOnly:false});return csrf}
export async function getSessionUser(req:Request):Promise<SessionUser|null>{if(localAdminEnabled()&&req.cookies?.flirra_local_admin===localSessionToken)return {id:0,email:process.env.LOCAL_ADMIN_EMAIL||'admin@gmail.com',role:'super_admin',accountType:'email',status:'active',displayName:'Local Administrator',csrfToken:req.cookies?.flirra_csrf||localCsrfToken};const raw=req.cookies?.[COOKIE];if(!raw)return null;const rows:any[]=await dbQuery(`SELECT u.id,u.email,CASE WHEN EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=u.id AND LOWER(REPLACE(r.name,' ','_')) IN ('super_admin','superadmin')) THEN 'super_admin' ELSE u.role END role,u.account_type accountType,u.status,p.display_name displayName,s.csrf_token csrfToken
 FROM sessions s JOIN users u ON u.id=s.user_id LEFT JOIN profiles p ON p.user_id=u.id
 WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP() LIMIT 1`,[hash(String(raw))]);return rows[0]||null}
export async function revokeSession(req:Request,res:Response){const raw=req.cookies?.[COOKIE];if(raw&&dbConfigured)await dbQuery('UPDATE sessions SET revoked_at=UTC_TIMESTAMP() WHERE token_hash=?',[hash(String(raw))]);res.clearCookie(COOKIE,{path:'/'});res.clearCookie('flirra_local_admin',{path:'/'});res.clearCookie('flirra_csrf',{path:'/'})}
export async function revokeAll(userId:number){await dbQuery('UPDATE sessions SET revoked_at=UTC_TIMESTAMP() WHERE user_id=? AND revoked_at IS NULL',[userId])}
export async function recordAudit(userId:number,action:string,targetType='auth',targetId:number|null=null,metadata:unknown=null){await dbQuery('INSERT INTO admin_audit_logs(admin_user_id,action,target_type,target_id,metadata) VALUES(?,?,?,?,?)',[userId,action,targetType,targetId,metadata?JSON.stringify(metadata):null]).catch(()=>undefined)}
export function csrfMatches(req:Request,user:SessionUser){if(!['POST','PUT','PATCH','DELETE'].includes(req.method))return true;return Boolean(user.csrfToken && req.get('x-csrf-token')===user.csrfToken)}
