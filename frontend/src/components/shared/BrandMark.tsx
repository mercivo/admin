interface BrandMarkProps {
  size?: number;
}

const BrandMark = ({ size = 32 }: BrandMarkProps) => (
  <img src={`${import.meta.env.BASE_URL}mercivo-mark.svg`} width={size} height={size}
    alt="" style={{ display: 'block', flex: `0 0 ${size}px` }} />
);

export default BrandMark;
