import '../globals.css';
import Header from '@/components/layout/Header';
import Footer from '@/components/layout/Footer';
import LayoutWrapper from '@/components/layout/LayoutWrapper';
import SessionExpiredBanner from '@/components/layout/SessionExpiredBanner';
import Providers from '@/components/providers/Providers';

export default function BlueLayout({ children }: { children: React.ReactNode }) {
  return (
    <Providers>
      <SessionExpiredBanner />
      <LayoutWrapper header={<Header />} footer={<Footer />}>
        {children}
      </LayoutWrapper>
    </Providers>
  );
}
