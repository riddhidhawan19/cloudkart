const path=require('path'),express=require('express'),{Pool}=require('pg'),bcrypt=require('bcryptjs'),jwt=require('jsonwebtoken'),
 multer=require('multer'),os=require('os'),crypto=require('crypto');
const {S3Client,PutObjectCommand,GetObjectCommand,HeadBucketCommand,CreateBucketCommand}=require('@aws-sdk/client-s3');
const E=process.env, pool=new Pool({connectionString:E.DATABASE_URL}), BUCKET=E.S3_BUCKET;
const s3=E.S3_ENDPOINT?new S3Client({region:E.S3_REGION,endpoint:E.S3_ENDPOINT,forcePathStyle:true,requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED',
  credentials:{accessKeyId:E.S3_ACCESS_KEY,secretAccessKey:E.S3_SECRET_KEY}}):null;
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024},fileFilter:(q,f,cb)=>cb(null,/^image\/(png|jpe?g|gif|webp)$/.test(f.mimetype))});
const app=express(); app.use(express.json()); app.use(express.static(path.join(__dirname,'..','frontend')));
const stats={started:Date.now(),requests:0}; app.use((q,r,n)=>{if(q.path.startsWith('/api'))stats.requests++;n();});
const wrap=f=>(q,r,n)=>f(q,r,n).catch(e=>{console.error(e);r.status(500).json({error:'Server error'});});
const auth=(role)=>(q,r,n)=>{try{q.user=jwt.verify((q.headers.authorization||'').slice(7),E.JWT_SECRET);
  if(role&&q.user.role!==role)return r.status(403).json({error:'Admins only'});n();}catch{r.status(401).json({error:'Please log in'});}};
const token=u=>jwt.sign({id:u.id,name:u.name,role:u.role},E.JWT_SECRET,{expiresIn:'7d'});

app.post('/api/register',wrap(async(q,r)=>{
  const{name,email,password}=q.body; if(!name||!email||!password||password.length<6)return r.status(400).json({error:'Name, email and a 6+ character password are required'});
  try{const u=(await pool.query('INSERT INTO users(name,email,password_hash) VALUES($1,$2,$3) RETURNING id,name,role',[name,email.toLowerCase(),await bcrypt.hash(password,10)])).rows[0];
    r.json({token:token(u),user:u});}catch{r.status(409).json({error:'Email already registered'});}}));
app.post('/api/login',wrap(async(q,r)=>{
  const u=(await pool.query('SELECT * FROM users WHERE email=$1',[(q.body.email||'').toLowerCase()])).rows[0];
  if(!u||!await bcrypt.compare(q.body.password||'',u.password_hash))return r.status(401).json({error:'Wrong email or password'});
  r.json({token:token(u),user:{id:u.id,name:u.name,role:u.role}});}));
const intp=(v,d,min,max)=>{v=parseInt(v);return isNaN(v)?d:Math.min(max,Math.max(min,v))};
const STATUSES={placed:['processing','cancelled'],processing:['shipped','cancelled'],shipped:['delivered'],delivered:[],cancelled:[]};
const SOLD="(SELECT COALESCE(SUM(i.qty),0)::int FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.product_id=p.id AND o.status<>'cancelled')";
const SORTS={price_asc:'p.price ASC,p.id',price_desc:'p.price DESC,p.id',newest:'p.created_at DESC,p.id DESC',popular:'sold DESC,p.id DESC'};
app.get('/api/products',wrap(async(q,r)=>{
  const Q=q.query,page=intp(Q.page,1,1,1e6),limit=intp(Q.limit,12,1,48),w=[],v=[];
  const add=(sql,val)=>{v.push(val);w.push(sql.replaceAll('?','$'+v.length))};
  if(Q.search)add('(p.name ILIKE ? OR p.description ILIKE ?)','%'+String(Q.search).slice(0,80).replace(/[%_\\]/g,'\\$&')+'%');
  if(Q.category)add('p.category=?',String(Q.category));
  if(Q.minPrice!==undefined&&Q.minPrice!==''&&!isNaN(+Q.minPrice))add('p.price>=?',+Q.minPrice);
  if(Q.maxPrice!==undefined&&Q.maxPrice!==''&&!isNaN(+Q.maxPrice))add('p.price<=?',+Q.maxPrice);
  if(Q.inStock==='true')w.push('p.stock>0');
  const where=w.length?'WHERE '+w.join(' AND '):'', order=SORTS[Q.sort]||'(p.stock>0) DESC,p.id';
  const total=(await pool.query('SELECT COUNT(*)::int n FROM products p '+where,v)).rows[0].n;
  const items=(await pool.query(`SELECT p.*,${SOLD} sold FROM products p ${where} ORDER BY ${order} LIMIT $${v.length+1} OFFSET $${v.length+2}`,[...v,limit,(page-1)*limit])).rows;
  const categories=(await pool.query('SELECT category,COUNT(*)::int n FROM products GROUP BY 1 ORDER BY 1')).rows;
  r.json({items,total,page,pages:Math.max(1,Math.ceil(total/limit)),limit,categories});}));
app.get('/api/products/:id',wrap(async(q,r)=>{const id=intp(q.params.id,0,0,2e9);
  const p=(await pool.query(`SELECT p.*,${SOLD} sold FROM products p WHERE p.id=$1`,[id])).rows[0]; if(!p)return r.status(404).json({error:'Product not found'});
  const related=(await pool.query('SELECT * FROM products WHERE category=$1 AND id<>$2 ORDER BY id LIMIT 4',[p.category,id])).rows;
  r.json({product:p,related});}));
function readProduct(b,partial){const o={};
  if(!partial||b.name!==undefined){const n=String(b.name||'').trim();if(!n||n.length>120)throw new Error('Product name is required (max 120 characters)');o.name=n;}
  if(!partial||b.price!==undefined){const x=Number(b.price);if(!(x>0)||x>1e7)throw new Error('Price must be a positive number');o.price=x;}
  if(!partial||b.stock!==undefined){const x=parseInt(b.stock===''||b.stock===undefined?0:b.stock);if(isNaN(x)||x<0||x>1e6)throw new Error('Stock must be 0 or more');o.stock=x;}
  if(b.category!==undefined)o.category=String(b.category).trim().slice(0,40)||'General';
  if(b.description!==undefined)o.description=String(b.description).slice(0,1000);
  return o;}
async function saveImage(f){if(!s3)throw new Error('Image storage is not configured');const key=crypto.randomUUID()+'-'+f.originalname.replace(/[^\w.]/g,'_');
  await s3.send(new PutObjectCommand({Bucket:BUCKET,Key:key,Body:f.buffer,ContentType:f.mimetype}));return key;}
const bad=(r,e)=>r.status(400).json({error:e.message});
app.post('/api/products',auth('admin'),upload.single('image'),wrap(async(q,r)=>{let o;try{o=readProduct(q.body,false)}catch(e){return bad(r,e)}
  const key=q.file?await saveImage(q.file):null;
  r.json((await pool.query('INSERT INTO products(name,price,stock,description,category,image_key) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[o.name,o.price,o.stock,o.description||'',o.category||'General',key])).rows[0]);}));
app.put('/api/products/:id',auth('admin'),upload.single('image'),wrap(async(q,r)=>{let o;try{o=readProduct(q.body,true)}catch(e){return bad(r,e)}
  if(q.file)o.image_key=await saveImage(q.file); const ks=Object.keys(o); if(!ks.length)return r.status(400).json({error:'Nothing to update'});
  const p=(await pool.query(`UPDATE products SET ${ks.map((k,i)=>k+'=$'+(i+1)).join(',')} WHERE id=$${ks.length+1} RETURNING *`,[...ks.map(k=>o[k]),intp(q.params.id,0,0,2e9)])).rows[0];
  p?r.json(p):r.status(404).json({error:'Product not found'});}));
app.delete('/api/products/:id',auth('admin'),wrap(async(q,r)=>{try{const n=(await pool.query('DELETE FROM products WHERE id=$1',[intp(q.params.id,0,0,2e9)])).rowCount;
  n?r.json({ok:true}):r.status(404).json({error:'Product not found'});}catch{r.status(409).json({error:'This product is part of past orders. Set its stock to 0 instead of deleting it.'})}}));
app.get('/api/img/:key',wrap(async(q,r)=>{try{if(!s3)throw 0;const o=await s3.send(new GetObjectCommand({Bucket:BUCKET,Key:q.params.key}));
  r.set('Content-Type',o.ContentType);r.set('Cache-Control','public,max-age=86400');o.Body.pipe(r);}catch{r.sendStatus(404);}}));
// wishlist (always scoped to the logged-in user)
app.get('/api/wishlist',auth(),wrap(async(q,r)=>r.json((await pool.query('SELECT p.* FROM wishlist w JOIN products p ON p.id=w.product_id WHERE w.user_id=$1 ORDER BY w.added_at DESC',[q.user.id])).rows)));
app.post('/api/wishlist/:id',auth(),wrap(async(q,r)=>{try{await pool.query('INSERT INTO wishlist(user_id,product_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[q.user.id,intp(q.params.id,0,0,2e9)]);r.json({ok:true})}catch{r.status(404).json({error:'Product not found'})}}));
app.delete('/api/wishlist/:id',auth(),wrap(async(q,r)=>{await pool.query('DELETE FROM wishlist WHERE user_id=$1 AND product_id=$2',[q.user.id,intp(q.params.id,0,0,2e9)]);r.json({ok:true});}));
// pricing is ALWAYS computed here from database prices, never from the browser
async function priceItems(c,items,lock){if(!Array.isArray(items)||!items.length)throw new Error('Cart is empty');let subtotal=0;const lines=[],seen=new Set();
  for(const it of items){const id=parseInt(it.id),qty=parseInt(it.qty);if(!(id>0)||!(qty>0)||qty>20||seen.has(id))throw new Error('Invalid cart item');seen.add(id);
    const p=(await c.query('SELECT * FROM products WHERE id=$1'+(lock?' FOR UPDATE':''),[id])).rows[0];
    if(!p)throw new Error('A product in your cart no longer exists');if(p.stock<qty)throw new Error(p.stock?'Only '+p.stock+' left of '+p.name:p.name+' is out of stock');
    subtotal+=p.price*qty;lines.push({p,qty});}
  return{lines,subtotal:Math.round(subtotal*100)/100};}
async function applyCoupon(c,code,subtotal){if(!code)return{discount:0,code:null};
  const cp=(await c.query('SELECT * FROM coupons WHERE code=$1 AND active',[String(code).trim().toUpperCase()])).rows[0];
  if(!cp)throw new Error('Invalid coupon code');if(cp.expires_at&&new Date(cp.expires_at)<new Date())throw new Error('This coupon has expired');
  if(subtotal<cp.min_order)throw new Error('Minimum order for this coupon is ₹'+Number(cp.min_order));
  const d=Math.min(Math.round((cp.kind==='percent'?subtotal*cp.value/100:Number(cp.value))*100)/100,subtotal);return{discount:d,code:cp.code};}
app.post('/api/coupons/validate',auth(),wrap(async(q,r)=>{try{const{subtotal}=await priceItems(pool,q.body.items,false),cp=await applyCoupon(pool,q.body.code,subtotal);
  r.json({subtotal,discount:cp.discount,code:cp.code,total:subtotal-cp.discount});}catch(e){bad(r,e)}}));
app.post('/api/orders',auth(),wrap(async(q,r)=>{const address=String(q.body.address||'').trim();
  if(address.length<8||address.length>300)return r.status(400).json({error:'Please enter a delivery address (at least 8 characters)'});
  const c=await pool.connect();try{await c.query('BEGIN');const{lines,subtotal}=await priceItems(c,q.body.items,true),cp=await applyCoupon(c,q.body.coupon,subtotal);
    const o=(await c.query('INSERT INTO orders(user_id,subtotal,discount,coupon_code,total,address) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[q.user.id,subtotal,cp.discount,cp.code,subtotal-cp.discount,address])).rows[0];
    for(const{p,qty}of lines){await c.query('UPDATE products SET stock=stock-$1 WHERE id=$2',[qty,p.id]);await c.query('INSERT INTO order_items(order_id,product_id,qty,price) VALUES($1,$2,$3,$4)',[o.id,p.id,qty,p.price]);}
    await c.query("INSERT INTO order_status_history(order_id,status) VALUES($1,'placed')",[o.id]);await c.query('COMMIT');r.json(o);
  }catch(e){await c.query('ROLLBACK');bad(r,e)}finally{c.release();}}));
app.get('/api/orders',auth(),wrap(async(q,r)=>{const admin=q.user.role==='admin';
  r.json((await pool.query(`SELECT o.id,o.total,o.status,o.created_at,u.name customer,
   (SELECT string_agg(p.name||' x'||i.qty,', ') FROM order_items i JOIN products p ON p.id=i.product_id WHERE i.order_id=o.id) items
   FROM orders o JOIN users u ON u.id=o.user_id ${admin?'':'WHERE o.user_id=$1'} ORDER BY o.id DESC LIMIT 100`,admin?[]:[q.user.id])).rows);}));
app.get('/api/orders/:id',auth(),wrap(async(q,r)=>{const o=(await pool.query('SELECT o.*,u.name customer FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=$1',[intp(q.params.id,0,0,2e9)])).rows[0];
  if(!o||(o.user_id!==q.user.id&&q.user.role!=='admin'))return r.status(404).json({error:'Order not found'});
  const items=(await pool.query('SELECT i.qty,i.price,p.id,p.name FROM order_items i JOIN products p ON p.id=i.product_id WHERE i.order_id=$1',[o.id])).rows;
  const history=(await pool.query('SELECT status,at FROM order_status_history WHERE order_id=$1 ORDER BY id',[o.id])).rows;r.json({...o,items,history});}));
app.patch('/api/orders/:id/status',auth('admin'),wrap(async(q,r)=>{const next=q.body.status,c=await pool.connect();
  try{await c.query('BEGIN');const o=(await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE',[intp(q.params.id,0,0,2e9)])).rows[0];
    if(!o)throw new Error('Order not found');if(!(STATUSES[o.status]||[]).includes(next))throw new Error('Cannot change an order from '+o.status+' to '+next);
    if(next==='cancelled')await c.query('UPDATE products p SET stock=p.stock+i.qty FROM order_items i WHERE i.order_id=$1 AND i.product_id=p.id',[o.id]);
    await c.query('UPDATE orders SET status=$1 WHERE id=$2',[next,o.id]);await c.query('INSERT INTO order_status_history(order_id,status) VALUES($1,$2)',[o.id,next]);
    await c.query('COMMIT');r.json({id:o.id,status:next});}catch(e){await c.query('ROLLBACK');bad(r,e)}finally{c.release();}}));
// Monitoring endpoints (cloud monitoring demo)
app.get('/api/health',wrap(async(q,r)=>{let db=false,storage=s3?false:'off';
  try{await pool.query('SELECT 1');db=true}catch{} if(s3){try{await s3.send(new HeadBucketCommand({Bucket:BUCKET}));storage=true}catch{}}
  r.status(db&&storage?200:503).json({api:true,database:db,storage});}));
// Read-only database viewer (admin only). Fixed table whitelist, no user SQL, secrets never selected.
const DB_TABLES=['users','products','orders','order_items','order_status_history','wishlist','coupons'];
const DB_HIDDEN={users:['password_hash']};
async function dbCols(t){return(await pool.query("SELECT column_name,data_type FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",[t])).rows.filter(c=>!(DB_HIDDEN[t]||[]).includes(c.column_name));}
app.get('/api/admin/db',auth('admin'),wrap(async(q,r)=>{const out=[];
  for(const t of DB_TABLES){const cols=await dbCols(t);if(!cols.length)continue;
    out.push({table:t,rows:(await pool.query('SELECT COUNT(*)::int n FROM "'+t+'"')).rows[0].n,columns:cols});}
  r.json({tables:out});}));
app.get('/api/admin/db/:table',auth('admin'),wrap(async(q,r)=>{const t=q.params.table;
  if(!DB_TABLES.includes(t))return r.status(404).json({error:'Unknown table'});
  const cols=await dbCols(t);if(!cols.length)return r.status(404).json({error:'Unknown table'});
  const list=cols.map(c=>'"'+c.column_name+'"').join(',');
  const total=(await pool.query('SELECT COUNT(*)::int n FROM "'+t+'"')).rows[0].n;
  const rows=(await pool.query('SELECT '+list+' FROM "'+t+'" LIMIT 50')).rows;
  r.json({table:t,total,shown:rows.length,columns:cols,hidden:DB_HIDDEN[t]||[],rows});}));
app.get('/api/metrics',wrap(async(q,r)=>{const tot=os.totalmem(),fr=os.freemem();
  r.json({cpuPercent:Math.min(100,Math.round(os.loadavg()[0]/os.cpus().length*100)),memPercent:Math.round((tot-fr)/tot*100),
  memUsedMB:Math.round((tot-fr)/1048576),memTotalMB:Math.round(tot/1048576),cpus:os.cpus().length,
  uptimeMin:Math.round((Date.now()-stats.started)/60000),requests:stats.requests,host:os.hostname()});}));

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function init(){
  for(let i=0;i<30;i++){try{await pool.query('SELECT 1');break}catch{console.log('waiting for database...');await sleep(2000)}}
  const lk=await pool.connect();await lk.query('SELECT pg_advisory_lock(42)'); // one server migrates at a time
  await lk.query(`CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'customer');
   CREATE TABLE IF NOT EXISTS products(id SERIAL PRIMARY KEY,name TEXT NOT NULL,description TEXT DEFAULT '',price NUMERIC(10,2) NOT NULL,stock INT NOT NULL DEFAULT 0,image_key TEXT);
   CREATE TABLE IF NOT EXISTS orders(id SERIAL PRIMARY KEY,user_id INT REFERENCES users(id),total NUMERIC(10,2) NOT NULL,status TEXT DEFAULT 'placed',created_at TIMESTAMPTZ DEFAULT now());
   CREATE TABLE IF NOT EXISTS order_items(order_id INT REFERENCES orders(id),product_id INT REFERENCES products(id),qty INT NOT NULL,price NUMERIC(10,2) NOT NULL);`);
  await pool.query("INSERT INTO users(name,email,password_hash,role) VALUES('Admin',$1,$2,'admin') ON CONFLICT DO NOTHING",[E.ADMIN_EMAIL,await bcrypt.hash(E.ADMIN_PASSWORD,10)]);
  if(!(await pool.query('SELECT 1 FROM products LIMIT 1')).rowCount)
    await pool.query(`INSERT INTO products(name,description,price,stock) VALUES('Wireless Earbuds','Bluetooth 5.3, 24h battery',1499,40),('Cotton Kurta','Breathable, regular fit',899,25),('Steel Water Bottle','1 litre, keeps cold 18h',649,60),('Study Desk Lamp','Dimmable LED, USB powered',799,30),('Backpack 30L','Laptop sleeve, rain cover',1299,20)`);
  await lk.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'General';
   ALTER TABLE products ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();
   ALTER TABLE orders ADD COLUMN IF NOT EXISTS subtotal NUMERIC(10,2);
   ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount NUMERIC(10,2) DEFAULT 0;
   ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_code TEXT;
   ALTER TABLE orders ADD COLUMN IF NOT EXISTS address TEXT;
   CREATE TABLE IF NOT EXISTS wishlist(user_id INT REFERENCES users(id) ON DELETE CASCADE,product_id INT REFERENCES products(id) ON DELETE CASCADE,added_at TIMESTAMPTZ DEFAULT now(),PRIMARY KEY(user_id,product_id));
   CREATE TABLE IF NOT EXISTS coupons(code TEXT PRIMARY KEY,kind TEXT NOT NULL,value NUMERIC(10,2) NOT NULL,min_order NUMERIC(10,2) DEFAULT 0,expires_at TIMESTAMPTZ,active BOOLEAN DEFAULT true);
   CREATE TABLE IF NOT EXISTS order_status_history(id SERIAL PRIMARY KEY,order_id INT REFERENCES orders(id) ON DELETE CASCADE,status TEXT NOT NULL,at TIMESTAMPTZ DEFAULT now());
   CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
   CREATE INDEX IF NOT EXISTS idx_products_price ON products(price);
   CREATE INDEX IF NOT EXISTS idx_products_created ON products(created_at);
   CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
   CREATE INDEX IF NOT EXISTS idx_items_product ON order_items(product_id);
   INSERT INTO order_status_history(order_id,status,at) SELECT o.id,o.status,o.created_at FROM orders o WHERE NOT EXISTS(SELECT 1 FROM order_status_history h WHERE h.order_id=o.id);
   INSERT INTO coupons(code,kind,value,min_order) VALUES('WELCOME10','percent',10,500),('FLAT100','fixed',100,999) ON CONFLICT DO NOTHING;
   UPDATE products SET category=CASE name WHEN 'Wireless Earbuds' THEN 'Electronics' WHEN 'Cotton Kurta' THEN 'Fashion' WHEN 'Steel Water Bottle' THEN 'Home & Kitchen' WHEN 'Study Desk Lamp' THEN 'Home & Kitchen' WHEN 'Backpack 30L' THEN 'Accessories' ELSE category END WHERE category='General';`);
  await lk.query('SELECT pg_advisory_unlock(42)');lk.release();
  if(s3)for(let i=0;i<15;i++){try{await s3.send(new HeadBucketCommand({Bucket:BUCKET}));break}catch{
    try{await s3.send(new CreateBucketCommand({Bucket:BUCKET}));break}catch{console.log('waiting for object storage...');await sleep(2000)}}}
  app.listen(3000,()=>console.log('CloudKart running on :3000'));
}
init();
