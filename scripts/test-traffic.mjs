import { build } from 'vite';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const dir = await mkdtemp(join(tmpdir(), 'f1-traffic-'));
try {
 await build({configFile:false,logLevel:'silent',build:{outDir:dir,lib:{entry:{traffic:resolve('src/physics/Traffic.ts'),car:resolve('src/physics/Car.ts'),vector:resolve('src/math/Vector2.ts'),race:resolve('src/ai/RaceTraffic.ts'),presets:resolve('src/track/Presets.ts'),track:resolve('src/track/Track.ts'),network:resolve('src/ai/NeuralNetwork.ts'),population:resolve('src/ai/Population.ts')},formats:['es'],fileName:(_,name)=>name+'.mjs'}}});
 const {Car} = await import(pathToFileURL(join(dir,'car.mjs')));
 const {Vector2} = await import(pathToFileURL(join(dir,'vector.mjs')));
 const {captureMotion,resolveTraffic,avoidTraffic,computeWake} = await import(pathToFileURL(join(dir,'traffic.mjs')));
 const {planRaceLine,updateRaceSafety,gap,YELLOW_EDGE_MARGIN,PASS_ABANDON} = await import(pathToFileURL(join(dir,'race.mjs')));
 const {Population} = await import(pathToFileURL(join(dir,'population.mjs')));
 const {Track} = await import(pathToFileURL(join(dir,'track.mjs')));
 const {NeuralNetwork} = await import(pathToFileURL(join(dir,'network.mjs')));
 // Seeded, so a run replays: cars and the trained network draw from Math.random.
 let testSeed=Number(process.env.TRAFFIC_SEED??7);Math.random=()=>{testSeed=(Math.imul(testSeed,1664525)+1013904223)>>>0;return testSeed/4294967296;};
 const car=(x,y,v=0)=>{const c=new Car(new Vector2(x,y),0);c.vel=new Vector2(v,0);c.speed=v;c.isRaceMode=true;return c;};
 // A rear-end collision at 100 m/s cannot tunnel through the other body.
 let a=car(0,0,100),b=car(20,0,0),m=captureMotion([a,b]);a.pos=new Vector2(40,0);
 resolveTraffic([a,b],m);assert.equal(a.eliminationReason,'car');assert.equal(b.eliminationReason,'car');assert.ok(b.pos.x-a.pos.x>=5.5);
 // Gentle contact preserves momentum, dissipates kinetic energy, and does not cause DNF.
 a=car(0,0,12);b=car(6,0,10);m=captureMotion([a,b]);a.pos.x=2;b.pos.x=7;
 const energy=a.totalMass*12**2+b.totalMass*10**2;
 resolveTraffic([a,b],m);assert.ok(a.isAlive&&b.isAlive);assert.ok(a.totalMass*a.speed**2+b.totalMass*b.speed**2<=energy);assert.ok(Math.abs(a.speed-b.speed)<1e-8);assert.ok(b.pos.x-a.pos.x>=5.5);
 // Parallel cars may pass without a collision; initial overlaps are separated.
 a=car(0,0,20);b=car(0,3,20);m=captureMotion([a,b]);a.pos.x=10;b.pos.x=10;resolveTraffic([a,b],m);assert.equal(a.recoveryTimer,0);
 a=car(0,0);b=car(0,0);m=captureMotion([a,b]);resolveTraffic([a,b],m);assert.ok(a.pos.dist(b.pos)>=1.8);
 // An off-centre touch spins both cars without creating kinetic (linear + yaw) energy.
 a=car(0,0,10);b=car(6,1.2,0);m=captureMotion([a,b]);a.pos.x=2;
 const ke=c=>c.totalMass*(c.speed**2+Car.YAW_INERTIA_FACTOR*c.angularVelocity**2)/2, keBefore=ke(a)+ke(b);
 resolveTraffic([a,b],m);assert.ok(a.isAlive&&b.isAlive);assert.ok(Math.abs(a.angularVelocity)>0.01&&Math.abs(b.angularVelocity)>0.01,'off-centre contact must spin the cars');
 assert.ok(ke(a)+ke(b)<=keBefore+1e-6,'contact must not add energy');
 // A centred rear-end touch does not spin either car.
 a=car(0,0,10);b=car(6,0,0);m=captureMotion([a,b]);a.pos.x=2;resolveTraffic([a,b],m);assert.ok(Math.abs(a.angularVelocity)<1e-9&&Math.abs(b.angularVelocity)<1e-9);
 // Wake: a tow and dirty air directly behind, clean air beside or alone, the same in training and the race.
 a=car(0,0,60);b=car(15,0,60);const beside=car(0,6,60);computeWake([a,b,beside]);
 assert.ok(a.wakeDrag<0.85&&a.wakeDownforce<0.95,'a car 9.5 m behind must get a tow and dirty air');
 assert.equal(b.wakeDrag,1);assert.equal(b.wakeDownforce,1);assert.ok(beside.wakeDrag>0.99);
 const alone=car(-60,0,60);computeWake([alone,b]);assert.equal(alone.wakeDownforce,1);assert.equal(alone.wakeDrag,1);
 const racing=a.wakeDrag;a.isRaceMode=!a.isRaceMode;computeWake([a,b]);assert.equal(a.wakeDrag,racing,'training and the race share the wake');
 // gapAhead: the nearest car ahead in the lane at any speed, not beside or behind.
 a=car(0,0,60);b=car(35.5,0,60);computeWake([a,b,beside]);assert.ok(Math.abs(a.gapAhead-30)<1e-9,'a car 30 m ahead in the lane');assert.equal(b.gapAhead,Infinity,'a car behind does not count');
 const side=car(30,10,60);computeWake([a,side]);assert.equal(a.gapAhead,Infinity,'a car 10 m beside does not count');
 const stopped=car(25.5,0,0);computeWake([a,stopped]);assert.ok(Math.abs(a.gapAhead-20)<1e-9,'a stopped car ahead counts');assert.equal(a.wakeDrag,1,'a stopped car gives no tow');
 // Crossing trajectories collide even when neither endpoint overlaps.
 a=car(-10,0,30);b=car(0,-10);b.heading=Math.PI/2;b.vel=new Vector2(0,30);m=captureMotion([a,b]);a.pos=new Vector2(10,0);b.pos=new Vector2(0,10);resolveTraffic([a,b],m);assert.equal(a.eliminationReason,'car');
 // Lapped and stopped traffic are obstacles; manual input remains under user control.
 a=car(0,0,30);b=car(12,0,10);b.raceLapsCompleted=3;a.raceLapsCompleted=1;
 let ctrl=avoidTraffic(a,[a,b],{throttle:1,brake:0,steer:0});assert.equal(ctrl.throttle,0);assert.ok(ctrl.brake>0);
 b.pos.y=4;ctrl=avoidTraffic(a,[a,b],{throttle:1,brake:0,steer:0});assert.equal(ctrl.throttle,1);
 b.pos.y=0;b.isAlive=false;b.vel.set(0,0);assert.ok(avoidTraffic(a,[a,b],{throttle:1,brake:0,steer:0}).brake>0);
 a.isManual=true;assert.equal(avoidTraffic(a,[a,b],{throttle:1,brake:0,steer:0}).throttle,1);
 // Long straight fixture permits an actual pass under the production steering/physics.
 const raw = [[0,0],[100,0],[200,0],[300,0],[400,0],[500,0],[600,0],[600,200],[500,200],[400,200],[300,200],[200,200],[100,200],[0,200]].map(p=>new Vector2(...p));
 const points=raw.map((center,i)=>{const tangent=raw[(i+1)%raw.length].sub(raw[(i+raw.length-1)%raw.length]).normalize(),normal=tangent.normal();return {center,tangent,normal,left:center.add(normal.mul(7)),right:center.sub(normal.mul(7)),curvature:[0,6,7,13].includes(i)?.01:0};});
 const circuit=new Track(points,14);
 a=car(150,0,28);b=car(173,0,18);
 a.brain=NeuralNetwork.createTrainedDriverNetwork(25);a.currentCheckpointIdx=2;b.currentCheckpointIdx=2;
 a.mistakesEnabled=false;b.mistakesEnabled=false;
 let passed=false,maxOffset=0;
 for(let step=0;step<2400;step++) {
   updateRaceSafety([a,b],circuit);planRaceLine(a,[a,b],circuit,1/120);
   a.updateSensors(circuit);
   const motion=captureMotion([a,b]);
   a.updatePhysics(avoidTraffic(a,[a,b],a.getAIControl(circuit),circuit),1/120,circuit);
   // Pace car follows the straight at 18 m/s; the attacking car uses actual physics.
   b.prevPos=b.pos.clone();b.pos.x+=18/120;
   resolveTraffic([a,b],motion);
   maxOffset=Math.max(maxOffset,Math.abs(a.pos.y));
   assert.ok(a.isAlive&&b.isAlive,'overtaking caused a collision');
   assert.equal(a.surface,'asphalt','overtaking left the asphalt');
   if(a.pos.x>b.pos.x+12 && a.lineDeviation<.05) {passed=true;break;}
 }
 assert.ok(passed,'driver failed to complete an actual pass and return to the racing line');
 // LiDAR sees other cars' bodies (not cars in the pits); the planner brakes and steers round a car
 // closing in ahead and steers away from one squeezing in alongside. Walls stay a separate reading.
 const scout=car(150,0,40),blocker=car(180,0,0);scout.currentCheckpointIdx=2;
 const mid=Math.floor(scout.rayAngles.length/2);
 scout.updateSensors(circuit,[scout,blocker]);
 assert.ok(Math.abs(scout.rayDistances[mid]*Car.RAY_MAX_DIST-27.25)<1e-6,'LiDAR must stop at the rear of the car ahead');
 assert.equal(scout.rayCars[mid],blocker);assert.ok(scout.rayWallDistances[mid]>scout.rayDistances[mid]);
 const braking=scout.planDrive(circuit);assert.ok(braking.guarded&&braking.expert.brake>0.3&&braking.expert.throttle===0,'no braking for a car seen ahead');
 blocker.isPitting=true;scout.updateSensors(circuit,[scout,blocker]);assert.equal(scout.rayCars[mid],null);
 // Alongside: on its line (steering near straight), a car 0.6 m away closing in from the left.
 const here=circuit.sampleSurface(scout.pos);scout.pos.y=scout.racingLine(circuit).offsetAt(here.index,here.fraction);
 scout.updateSensors(circuit,[scout,blocker]);const freeSteer=scout.planDrive(circuit).idealSteer;
 const squeeze=car(150,scout.pos.y+2.5,40);squeeze.vel=new Vector2(40,-2);scout.updateSensors(circuit,[scout,squeeze]);
 assert.ok(scout.planDrive(circuit).idealSteer<freeSteer-0.01,'no steering away from a car alongside');
 assert.ok(maxOffset>2.8,'driver did not use another line');
 // The default training mode must also have physical contact, not ghost cars.
 const training=new Population(2,circuit);
 const [trainingRear,trainingFront]=training.cars;
 for(const c of training.cars) {c.reset(new Vector2(150,0),0,true,2);c.isManual=true;c.manualControl={throttle:0,brake:0,steer:0};}
 trainingFront.pos=new Vector2(156.2,0);trainingRear.vel=new Vector2(60,0);trainingRear.speed=60;
 // Two 1/120 s steps cover the 1 m closing distance of the former single 1/60 s step.
 for(let step=0;step<2;step++)training.update(1/120,circuit);
 assert.equal(trainingRear.eliminationReason,'car');assert.equal(trainingFront.eliminationReason,'car');
 assert.equal(trainingRear.length,5.5);assert.equal(trainingRear.width,1.9);
 assert.deepEqual(Car.getDimensionsForTrackWidth(14),{length:5.5,width:1.9,effectiveTrackWidth:14});
 // An occupied start slot sends the respawn to the nearest free one, never onto another car.
 const slot=circuit.getGridSlot(0);
 trainingFront.isAlive=true;trainingFront.pos=slot.pos.clone();trainingFront.vel.set(0,0);trainingFront.speed=0;
 trainingRear.respawnTimer=0;trainingRear.wreckRemoved=true;
 training.update(1/120,circuit);
 assert.equal(trainingRear.isAlive,true,'an occupied own slot blocked the respawn');
 assert.ok(trainingRear.pos.dist(trainingFront.pos)>6,'respawn placed a car in an occupied slot');
 // Nor in the path of a car about to pass the slot: a standstill respawn there is a rear-end crash.
 trainingRear.isAlive=false;trainingRear.respawnTimer=0;trainingRear.wreckRemoved=true;
 trainingFront.pos=slot.pos.sub(Vector2.fromAngle(slot.heading).mul(40));trainingFront.heading=slot.heading;trainingFront.vel=Vector2.fromAngle(slot.heading).mul(50);trainingFront.speed=50;
 training.update(1/120,circuit);
 if(trainingRear.isAlive){const ahead=gap(circuit,trainingFront.pos,trainingRear.pos);assert.ok(!(ahead>0&&ahead<6+50*3),`respawn ${ahead.toFixed(1)} m ahead of a car at 50 m/s`);}
 // Wrecks produce a local yellow and are cleared after a fixed time (WRECK_CLEAR_SECONDS).
 a=car(150,0,35);b=car(190,0,0);b.isAlive=false;b.eliminationReason='car';
 updateRaceSafety([a,b],circuit);assert.equal(a.yellowFlag,true);assert.equal(b.wreckAge,0);
 planRaceLine(a,[a,b],circuit,1/120);assert.notEqual(a.raceLineOffset,0,'yellow flag must allow bypassing a wreck');assert.equal(a.overtakingTargetName,'');
 ctrl=avoidTraffic(a,[a,b],{throttle:1,brake:0,steer:0});assert.equal(ctrl.throttle,0);assert.ok(ctrl.brake>0);
 const rival=car(172,3,20);planRaceLine(a,[a,rival,b],circuit,1/120);assert.equal(a.overtakingTargetName,'','live overtaking under yellow');
 const far=car(400,0,20);updateRaceSafety([a,b,far],circuit);assert.equal(far.yellowFlag,false,'yellow must stay local');
 // A wreck deep in the runoff is no hazard to the field; one at the edge still is.
 for(const [beyond,yellow] of [[YELLOW_EDGE_MARGIN+5,false],[YELLOW_EDGE_MARGIN-2,true]]){const runoffWreck=car(190,circuit.width/2+beyond,0);runoffWreck.isAlive=false;runoffWreck.eliminationReason='stuck';const passer=car(150,0,35);updateRaceSafety([passer,runoffWreck],circuit);assert.equal(passer.yellowFlag,yellow,`yellow for a wreck ${beyond} m beyond the edge`);}
 for(let t=0;t<14.9*120;t++)updateRaceSafety([a,b],circuit,1/120);assert.equal(b.wreckRemoved,false,'wreck stays until the marshals arrive');
 for(let t=0;t<0.2*120;t++)updateRaceSafety([a,b],circuit,1/120);assert.equal(b.wreckRemoved,true,'wreck cleared after about 15 s');assert.equal(a.yellowFlag,false);
 const after=avoidTraffic(a,[a,b],{throttle:1,brake:0,steer:0});assert.equal(after.brake,0,'removed wreck remains an obstacle');
 // Both overtaking corridors occupied: wait instead of cutting into another car.
 const waiting=car(150,0,25), slow=car(172,0,18), left=car(160,3.2,18), right=car(160,-3.2,18);
 planRaceLine(waiting,[waiting,slow,left,right],circuit,1/120);
 assert.equal(waiting.raceLineOffset,0);assert.equal(waiting.overtakingTargetName,'');
 // A rival that pulls away ends the pass (here one the car pulled out of the tow for on the straight): the car does not hold a lane beside a car far up the road.
 const chaser=car(150,0,25), quick=car(165,0,18);quick.driverName='Quick';
 planRaceLine(chaser,[chaser,quick],circuit,1/120);assert.equal(chaser.overtakingTargetName,'Quick','a faster car closing in starts a pass');
 quick.pos=new Vector2(150+PASS_ABANDON+10,0);planRaceLine(chaser,[chaser,quick],circuit,1/120);assert.equal(chaser.overtakingTargetName,'','a pass on a rival that pulled away is given up');
 // Future lane reservations behind the queue leader cannot deadlock a wreck bypass.
 const queueLeader=car(150,0),follower=car(140,0),queueWreck=car(180,0),occupiedLeft=car(165,-3.2);
 queueLeader.yellowFlag=follower.yellowFlag=true;queueWreck.isAlive=false;
 planRaceLine(follower,[follower,queueWreck],circuit,1/120);
 assert.ok(follower.raceLineOffset>0);
 planRaceLine(queueLeader,[queueLeader,follower,queueWreck,occupiedLeft],circuit,1/120);
 assert.ok(queueLeader.raceLineOffset>0,'rear reservation blocked the only physically free bypass');
 assert.equal(queueLeader.overtakingTargetName,'');
 // A real yellow-flag approach may avoid a wreck, but cannot pass a moving rival.
 const cautious=car(250,0,28), pace=car(270,0,18), wreck=car(400,0);
 cautious.brain=NeuralNetwork.createTrainedDriverNetwork(25);cautious.currentCheckpointIdx=3;cautious.mistakesEnabled=false;
 wreck.isAlive=false;wreck.eliminationReason='car';
 for(let step=0;step<600;step++) {
   updateRaceSafety([cautious,pace,wreck],circuit);assert.equal(cautious.yellowFlag,true);
   planRaceLine(cautious,[cautious,pace,wreck],circuit,1/120);cautious.updateSensors(circuit);
   const motion=captureMotion([cautious,pace,wreck]);
   cautious.updatePhysics(avoidTraffic(cautious,[cautious,pace,wreck],cautious.getAIControl(circuit),circuit),1/120,circuit);
   pace.pos.x+=18/120;resolveTraffic([cautious,pace,wreck],motion);
   assert.ok(cautious.pos.x<pace.pos.x,'moving rival was passed under yellow');
   assert.ok(cautious.isAlive,'yellow approach caused a crash');
 }
 // A yellow queue must physically bypass a wreck, rather than remain stopped forever.
 const yellowQueue=[car(210,0,12),car(197,3.2,12),car(184,-3.2,12)];
 const yellowWreck=car(250,0);yellowWreck.isAlive=false;
 for(const c of yellowQueue) {c.brain=NeuralNetwork.createTrainedDriverNetwork(25);c.currentCheckpointIdx=3;c.mistakesEnabled=false;}
 const yellowField=[...yellowQueue,yellowWreck];
 for(let step=0;step<3000 && yellowQueue.some(c=>c.pos.x<280);step++) {
   updateRaceSafety(yellowField,circuit);
   const motion=captureMotion(yellowField);
   for(const c of yellowQueue) {
     planRaceLine(c,yellowField,circuit,1/120);c.updateSensors(circuit);
     c.updatePhysics(avoidTraffic(c,yellowField,c.getAIControl(circuit),circuit),1/120,circuit);
   }
   resolveTraffic(yellowField,motion);
   assert.ok(yellowQueue.every(c=>c.isAlive),'yellow queue crashed while bypassing');
 }
 assert.ok(yellowQueue.every(c=>c.pos.x>280),'yellow queue failed to continue past the wreck: '+JSON.stringify(yellowQueue.map(c=>[c.pos.x,c.pos.y,c.speed,c.raceLineOffset])));
 // Marshals clear a wreck after WRECK_CLEAR_SECONDS of simulation time, independent of the step size,
 // and never remove a live car.
 for(const dt of [1/30,1/60,1/120]) {
   const waiting=car(210,0), obstruction=car(220,0);obstruction.isAlive=false;
   for(let i=0;i<Math.round(14.5/dt);i++) updateRaceSafety([waiting,obstruction],circuit,dt);
   assert.equal(obstruction.wreckRemoved,false,'wreck cleared too early at dt '+dt);
   assert.equal(waiting.yellowFlag,true);
   for(let i=0;i<Math.round(1/dt);i++) updateRaceSafety([waiting,obstruction],circuit,dt);
   assert.equal(obstruction.wreckRemoved,true,'wreck not cleared after ~15 s at dt '+dt);
   assert.equal(waiting.wreckRemoved,false,'a live car is never cleared');
   assert.ok(waiting.isAlive);assert.equal(waiting.yellowFlag,false);
   waiting.currentCheckpointIdx=3;
   for(let i=0;i<240;i++) waiting.updatePhysics(avoidTraffic(waiting,[waiting,obstruction],{throttle:1,brake:0,steer:0},circuit),1/120,circuit);
   assert.ok(waiting.pos.x>215,'queue did not resume after marshal clearance');
 }
 // Waiting behind blocked traffic is not a driver-stagnation DNF.
 const queued=car(150,0),blocked=car(156,0);queued.brain=NeuralNetwork.createTrainedDriverNetwork(25);queued.currentCheckpointIdx=2;queued.timeSinceCheckpoint=9.98;
 for(let step=0;step<240;step++) queued.updatePhysics(avoidTraffic(queued,[queued,blocked],{throttle:1,brake:0,steer:0},circuit),1/120,circuit);
 assert.ok(queued.isAlive);assert.equal(queued.timeSinceCheckpoint,9.98);
 // A removed wreck has neither rendering nor physical collision presence.
 const removed=car(400,0);removed.isAlive=false;removed.wreckRemoved=true;
 const clear=car(380,0,50),clearMotion=captureMotion([clear,removed]);clear.pos.x=420;
 resolveTraffic([clear,removed],clearMotion);assert.ok(clear.isAlive);assert.equal(clear.recoveryTimer,0);
 // Independent SAT check of the rendered rectangles throughout real training.
 // Cars in the pits or with a removed wreck are not drawn (CarFleet) and have no collision body.
 const overlap=(first,second)=>{
   if([first,second].some(c=>c.isPitting||c.wreckRemoved)) return false;
   const axes=[Vector2.fromAngle(first.heading),Vector2.fromAngle(first.heading).normal(),Vector2.fromAngle(second.heading),Vector2.fromAngle(second.heading).normal()];
   const delta=second.pos.sub(first.pos);
   return axes.every(axis=>{
     const radius=c=>c.length/2*Math.abs(Vector2.fromAngle(c.heading).dot(axis))+c.width/2*Math.abs(Vector2.fromAngle(c.heading).normal().dot(axis));
     return Math.abs(delta.dot(axis)) < radius(first)+radius(second)-.002;
   });
 };
 const {Presets}=await import(pathToFileURL(join(dir,'presets.mjs')));
 const checked=[];
 for(const initialSeed of [145,456,789]) {
   let seed=initialSeed;Math.random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
   const gp=Presets.createGrandPrixTrack(14),pop=new Population(10,gp);
   for(let step=0;step<120*120;step++) {
     pop.update(1/120,gp);
     for(let i=0;i<pop.cars.length;i++) for(let j=i+1;j<pop.cars.length;j++) assert.equal(overlap(pop.cars[i],pop.cars[j]),false,`rendered training bodies overlapped at seed ${initialSeed}, step ${step}, pair ${i}/${j}`);
   }
   checked.push({seed:initialSeed,laps:pop.teamRecords.reduce((sum,r)=>sum+r.lapsCount,0)});
 }
 console.log('120-second training runs without overlapping rendered bodies:',JSON.stringify(checked));
 console.log('Race traffic: actual pass completed, lateral separation',maxOffset.toFixed(2),'m; yellow flags and timed wreck clearance passed.');
 console.log('Traffic regressions passed: swept rear-end/crossing collisions, light contact, separation, energy, passing and AI braking.');
} finally {await rm(dir,{recursive:true,force:true});}
