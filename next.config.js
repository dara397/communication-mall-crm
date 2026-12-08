/** @type {import('next').NextConfig} */
module.exports = {
  async rewrites() {
    // The Lead Desk is a single static page (public/desk.html) behind sign-in.
    return [{ source: '/desk', destination: '/desk.html' }];
  },
};
