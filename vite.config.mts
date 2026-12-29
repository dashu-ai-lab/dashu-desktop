import { defineConfig } from 'vite';

function demoPorts(demo:boolean) {
  if(!demo)return {};
  const port=Number(process.env.CONTROL_LISTEN_PORT ?? '8081');
  if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('CONTROL_LISTEN_PORT must be 1024–65535');
  const raw=process.env.CONTROL_PROJECT_LISTEN_PORT;
  const projectPort=raw===undefined?undefined:Number(raw);
  if(projectPort!==undefined&&(!Number.isInteger(projectPort)||projectPort<1024||projectPort>65535||projectPort===port)) {
    throw new Error('CONTROL_PROJECT_LISTEN_PORT must be 1024–65535 and different from CONTROL_LISTEN_PORT');
  }
  return {port,projectPort};
}
export default defineConfig(({command, isPreview}) => {
  const trial = command === 'build' && process.env.ENTERPRISE_OFFLINE_TRIAL === '1';
  const demo = !trial && process.env.ENTERPRISE_LOCAL_DEMO === '1' && process.env.ENTERPRISE_MANAGED_LOGIN !== '1';
  const managed = !trial && !demo;
  const {port,projectPort}=demoPorts(demo);
  const enabled = demo && command === 'serve' && !isPreview && projectPort !== undefined;
  return {
    define: { __PROJECT_FIXTURE_ENABLED__: JSON.stringify(enabled), __OFFLINE_TRIAL__: JSON.stringify(trial), __MANAGED_LOGIN__: JSON.stringify(managed) },
    plugins: enabled ? [{
      name: 'project-fixture-readonly',
      configureServer(server) {
        server.middlewares.use((req,res,next) => {
          const path = req.url?.split('?')[0] ?? '';
          if (path !== '/project-fixture' && !path.startsWith('/project-fixture/')) return next();
          const allowed = /^\/project-fixture\/api\/v2\/(?:environment|me|projects(?:\/[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,127}(?:\/(?:tasks|services))?)?|tasks\/[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,127}(?:\/events)?)$/;
          if (!allowed.test(path)) {res.statusCode=404;res.end();return;}
          if (req.method !== 'GET') {res.statusCode=405;res.setHeader('Allow','GET');res.end();return;}
          next();
        });
      },
    }] : [],
    server: { proxy: !demo ? {} : {
      '^/api/v[12](?:/|$)': { target: `http://127.0.0.1:${port}`, changeOrigin: true },
      ...(enabled ? { '^/project-fixture/api/v2(?:/|$)': {
        target: `http://127.0.0.1:${projectPort}`, changeOrigin: true, rewrite: (path:string) => path.slice('/project-fixture'.length),
      } } : {}),
    } },
  };
});
