import { redirect } from 'next/navigation';

// The portal home is the PG Blueprint Lead Desk. The former Tele Express
// dashboard still lives at /dashboard, unlinked.
export default function Home() {
  redirect('/desk');
}
