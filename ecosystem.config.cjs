module.exports = {
  apps: [{
    name: 'crypto-dashboard',
    script: './dist/index.js',
    cwd: '/home/ubuntu/crypto-dashboard',
    env: {
      PORT: '3000',
      NODE_ENV: 'production',
      OPENAI_API_KEY: 'cr_b1fba44be8947ba8687fc33442b5cadc107d90ffe53084935e6783dabbb1a91e',
      OPENAI_BASE_URL: 'https://apikey.soxio.me/openai',
      OPENAI_MODEL: 'gpt-5.4',
      OPENAI_MODEL_FAST: 'gpt-5.4',
      OPENAI_MODEL_BALANCED: 'gpt-5.4',
      OPENAI_MODEL_DEEP: 'gpt-5.4',
      SOXIO_API_KEY: 'cr_b1fba44be8947ba8687fc33442b5cadc107d90ffe53084935e6783dabbb1a91e',
      LANYI_BASE_URL: 'http://1.95.142.151:3000/v1',
      LANYI_API_KEY: 'sk-O1VXxjmgT4aKUGP6JtniilAUhjKzCvwRMcbs4bgLm5R3Kn40',
      JWT_SECRET: 'crypto-dashboard-v8-secret-2026',
    }
  }]
};
