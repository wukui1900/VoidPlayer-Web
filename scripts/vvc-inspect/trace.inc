// Included inside namespace vvdec. Read reconstructed state before the picture is recycled.
static void vpTrace(Picture* pic)
{
  const char* target = std::getenv("VP_AU");
  if (!target || pic->getDecodingOrderNumber() != std::atoi(target)) return;
  CodingStructure& cs = *pic->cs;
  const auto& pcv = *cs.pcv;
  printf("FRAME %d %d %d %d\n", pic->poc, int(pcv.lumaWidth), int(pcv.lumaHeight), int(pcv.maxCUWidth));
  for (unsigned id = 0; id < pcv.sizeInCtus; ++id) {
    const auto& ctu = cs.getCtuData(id);
    printf("CTU %d", ctu.vpMerge);
    for (int c = 0; c < 3; ++c) {
      const auto& s = ctu.saoParam[c];
      if (s.modeIdc == SAO_MODE_OFF) printf(" 0 0 0 0 0 0");
      else if (s.typeIdc == SAO_TYPE_BO) {
        printf(" 1 %d", s.typeAuxInfo);
        for (int k = 0; k < 4; ++k) printf(" %d", s.offset[(s.typeAuxInfo + k) & 31]);
      } else {
        printf(" 2 %d %d %d %d %d", s.typeIdc, s.offset[0], s.offset[1], s.offset[3], s.offset[4]);
      }
    }
    const auto& a = ctu.alfParam;
    printf(" %d %d %d %d\n", a.alfCtuEnableFlag[0], a.alfCtuEnableFlag[1], a.alfCtuEnableFlag[2],
           a.alfCtuEnableFlag[0] ? int(a.alfCtbFilterIndex) : -1);
    for (auto& cu : cs.traverseCUs(id)) {
      if (!cu.Y().valid() || cu.chType() != CH_L) continue;
      const auto& y = cu.Y();
      printf("CU %d %d %d %d %d %d %d %d %d %d %d %d %d %d ", int(y.x), int(y.y), int(y.width), int(y.height),
             cu.qp, cu.qtDepth, int(cu.predMode()), cu.skip(), cu.mergeFlag(), cu.affineFlag() ? int(cu.affineType()) + 1 : 0,
             cu.geoFlag() ? int(cu.geoSplitDir) : -1, cu.ciipFlag(), cu.dmvrCondition(), int(cu.mipFlag()) | (int(cu.lfnstIdx()) << 1) | (cu.predMode() == MODE_INTER && !cu.mergeFlag() ? (int(cu.imv()) + 1) << 3 : 0) |
             (cu.predMode() == MODE_INTER && cu.mergeFlag() ? (cu.mergeType() == MRG_TYPE_SUBPU_ATMVP ? 64 : cu.mmvdFlag() ? 128 : 0) : 0));
      for (unsigned d = 0; d < cu.depth; ++d) printf("%d", int((cu.vpSplits >> (4*d)) & 15));
      puts(".");
      for (auto& tu : TUTraverser(&cu.firstTU, cu.lastTU->next)) {
        const auto& r = tu.Y();
        if (r.valid()) printf("TU %d %d %d %d %d %d\n", int(r.x), int(r.y), int(r.width), int(r.height), int(tu.cbf), int(tu.mtsIdx(0)));
      }
      if (cu.predMode() != MODE_INTER) continue;
      // DMVR updates the sampled motion field, but cu.mv retains the merge pair.
      if (cu.dmvrCondition()) {
        printf("BASE %d %d %d %d\n", cu.mv[0][0].getHor(), cu.mv[0][0].getVer(), cu.mv[1][0].getHor(), cu.mv[1][0].getVer());
      }
      // Runs count consecutive luma 4x4 cells within this CU, in raster order.
      const MotionInfo* last = nullptr;
      unsigned run = 0;
      const auto emit = [&]() {
        printf("MV %u", run);
        for (int l = 0; l < 2; ++l) {
          const int idx = last->miRefIdx[l];
          if (idx < 0 || idx >= cu.slice->getNumRefIdx(RefPicList(l))) printf(" -1 0 0 0");
          else printf(" %d %d %d %d", idx, cu.slice->getRefPOC(RefPicList(l), idx), last->mv[l].getHor(), last->mv[l].getVer());
        }
        puts("");
      };
      for (int j = 0; j < int(y.height); j += 4) for (int i = 0; i < int(y.width); i += 4) {
        const auto& mi = cu.getMotionInfo(Position(y.x+i, y.y+j));
        if (last && mi != *last) { emit(); run = 0; }
        last = &mi;
        ++run;
      }
      if (last) emit();
    }
  }
}
