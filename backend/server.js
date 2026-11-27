const path=require('path'),express=require('express'),{Pool}=require('pg'),bcrypt=require('bcryptjs'),jwt=require('jsonwebtoken'),
 multer=require('multer'),os=require('os'),crypto=require('crypto');
const {S3Client,PutObjectCommand,GetObjectCommand,HeadBucketCommand,CreateBucketCommand}=require('@aws-sdk/client-s3');
const E=process.env, pool=new Pool({connectionString:E.DATABASE_URL}), BUCKET=E.S3_BUCKET;
const s3=E.S3_ENDPOINT?new S3Client({region:E.S3_REGION,endpoint:E.S3_ENDPOINT,forcePathStyle:true,requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED',
  credentials:{accessKeyId:E.S3_ACCESS_KEY,secretAccessKey:E.S3_SECRET_KEY}}):null;
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024}});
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
app.get('/api/products',wrap(async(q,r)=>r.json((await pool.query('SELECT * FROM products ORDER BY id DESC')).rows)));
app.post('/api/products',auth('admin'),upload.single('image'),wrap(async(q,r)=>{
  const{name,price,stock,description}=q.body; let key=null;
  if(q.file&&s3){key=crypto.randomUUID()+'-'+q.file.originalname.replace(/[^\w.]/g,'_');
    await s3.send(new PutObjectCommand({Bucket:BUCKET,Key:key,Body:q.file.buffer,ContentType:q.file.mimetype}));}
  r.json((await pool.query('INSERT INTO products(name,price,stock,description,image_key) VALUES($1,$2,$3,$4,$5) RETURNING *',[name,price,stock||0,description||'',key])).rows[0]);}));
app.get('/api/img/:key',wrap(async(q,r)=>{try{if(!s3)throw 0;const o=await s3.send(new GetObjectCommand({Bucket:BUCKET,Key:q.params.key}));
  r.set('Content-Type',o.ContentType);r.set('Cache-Control','public,max-age=86400');o.Body.pipe(r);}catch{r.sendStatus(404);}}));
app.post('/api/orders',auth(),wrap(async(q,r)=>{
  const items=q.body.items||[]; if(!items.length)return r.status(400).json({error:'Cart is empty'});
  const c=await pool.connect(); try{await c.query('BEGIN');let total=0;const lines=[];
    for(const it of items){const p=(await c.query('SELECT * FROM products WHERE id=$1 FOR UPDATE',[it.id])).rows[0];
      if(!p||p.stock<it.qty)throw new Error('Not enough stock for '+(p?p.name:'item'));
      await c.query('UPDATE products SET stock=stock-$1 WHERE id=$2',[it.qty,p.id]);total+=p.price*it.qty;lines.push([p.id,it.qty,p.price]);}
    const o=(await c.query('INSERT INTO orders(user_id,total) VALUES($1,$2) RETURNING *',[q.user.id,total])).rows[0];
    for(const l of lines)await c.query('INSERT INTO order_items(order_id,product_id,qty,price) VALUES($1,$2,$3,$4)',[o.id,...l]);
    await c.query('COMMIT');r.json(o);}catch(e){await c.query('ROLLBACK');r.status(400).json({error:e.message});}finally{c.release();}}));
app.get('/api/orders',auth(),wrap(async(q,r)=>{const admin=q.user.role==='admin';
  r.json((await pool.query(`SELECT o.id,o.total,o.status,o.created_at,u.name customer,
   (SELECT string_agg(p.name||' x'||i.qty,', ') FROM order_items i JOIN products p ON p.id=i.product_id WHERE i.order_id=o.id) items
   FROM orders o JOIN users u ON u.id=o.user_id ${admin?'':'WHERE o.user_id=$1'} ORDER BY o.id DESC LIMIT 100`,admin?[]:[q.user.id])).rows);}));
// Monitoring endpoints (cloud monitoring demo)
app.get('/api/health',wrap(async(q,r)=>{let db=false,storage=s3?false:'off';
  try{await pool.query('SELECT 1');db=true}catch{} if(s3){try{await s3.send(new HeadBucketCommand({Bucket:BUCKET}));storage=true}catch{}} 
  r.status(db&&storage?200:503).json({api:true,database:db,storage});}));
app.get('/api/metrics',wrap(async(q,r)=>{const tot=os.totalmem(),fr=os.freemem();
  r.json({cpuPercent:Math.min(100,Math.round(os.loadavg()[0]/os.cpus().length*100)),memPercent:Math.round((tot-fr)/tot*100),
  memUsedMB:Math.round((tot-fr)/1048576),memTotalMB:Math.round(tot/1048576),cpus:os.cpus().length,
  uptimeMin:Math.round((Date.now()-stats.started)/60000),requests:stats.requests,host:os.hostname()});}));

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function init(){
  for(let i=0;i<30;i++){try{await pool.query('SELECT 1');break}catch{console.log('waiting for database...');await sleep(2000)}}
  await pool.query(`CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'customer');
   CREATE TABLE IF NOT EXISTS products(id SERIAL PRIMARY KEY,name TEXT NOT NULL,description TEXT DEFAULT '',price NUMERIC(10,2) NOT NULL,stock INT NOT NULL DEFAULT 0,image_key TEXT);
   CREATE TABLE IF NOT EXISTS orders(id SERIAL PRIMARY KEY,user_id INT REFERENCES users(id),total NUMERIC(10,2) NOT NULL,status TEXT DEFAULT 'placed',created_at TIMESTAMPTZ DEFAULT now());
   CREATE TABLE IF NOT EXISTS order_items(order_id INT REFERENCES orders(id),product_id INT REFERENCES products(id),qty INT NOT NULL,price NUMERIC(10,2) NOT NULL);`);
  await pool.query("INSERT INTO users(name,email,password_hash,role) VALUES('Admin',$1,$2,'admin') ON CONFLICT DO NOTHING",[E.ADMIN_EMAIL,await bcrypt.hash(E.ADMIN_PASSWORD,10)]);
  if(!(await pool.query('SELECT 1 FROM products LIMIT 1')).rowCount)
    await pool.query(`INSERT INTO products(name,description,price,stock) VALUES('Wireless Earbuds','Bluetooth 5.3, 24h battery',1499,40),('Cotton Kurta','Breathable, regular fit',899,25),('Steel Water Bottle','1 litre, keeps cold 18h',649,60),('Study Desk Lamp','Dimmable LED, USB powered',799,30),('Backpack 30L','Laptop sleeve, rain cover',1299,20)`);
  if(s3)for(let i=0;i<15;i++){try{await s3.send(new HeadBucketCommand({Bucket:BUCKET}));break}catch{
    try{await s3.send(new CreateBucketCommand({Bucket:BUCKET}));break}catch{console.log('waiting for object storage...');await sleep(2000)}}}
  app.listen(3000,()=>console.log('CloudKart running on :3000'));
}
init();
