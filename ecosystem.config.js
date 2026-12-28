// pm2: mantém scraper e painel (que gerencia os chips de WhatsApp dinamicamente) rodando
module.exports = {
    apps: [
        {
            name: 'scraper',
            script: 'server.js',
            autorestart: true,
            restart_delay: 30000,
            max_restarts: 50,
            max_memory_restart: '800M',
            out_file: 'logs/scraper.out.log',
            error_file: 'logs/scraper.err.log',
            time: true,
            env: { HEADLESS: 'true' },
        },
        {
            name: 'painel',
            script: 'painel.js',
            autorestart: true,
            restart_delay: 5000,
            max_restarts: 30,
            out_file: 'logs/painel.out.log',
            error_file: 'logs/painel.err.log',
            time: true,
        },
        {
            name: 'enriquecedor',
            script: 'enriquecer-leads.js',
            args: '--todos',
            autorestart: false,          // para automaticamente quando zerar a fila
            max_memory_restart: '900M',
            out_file: 'logs/enriquecer.out.log',
            error_file: 'logs/enriquecer.err.log',
            time: true,
        },
    ],
};
